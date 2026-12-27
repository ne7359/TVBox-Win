'use strict';
const http = require('http');
const https = require('https');
const { decodeBody } = require('../response-body');
const dns = require('dns');
const UA_DEFAULT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const HTTP_TIMEOUT = 15000;
const MAX_REDIRECTS = 6;
const MAX_BODY = 8 * 1024 * 1024;

// 仅记录当前实例的服务地址。重新初始化后不持有上一次的端口。
const endpoints = { backendUrl: require('../transport').ENGINE };
const localPorts = new Set();
function setEndpoints({ backendUrl, gatewayUrl }) {
  if (backendUrl) endpoints.backendUrl = backendUrl;
  localPorts.clear();
  for (const value of [endpoints.backendUrl, gatewayUrl]) {
    if (value && new URL(value).port) localPorts.add(new URL(value).port);
  }
}

function mergeHeaders(...sources) {
  const out = {};
  const names = new Map();
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [rawKey, rawValue] of Object.entries(source)) {
      const key = String(rawKey || '').trim();
      if (!key || rawValue === undefined || rawValue === null) continue;
      const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
      if (typeof value === 'string' && !value.trim()) continue;
      const lower = key.toLowerCase();
      const previous = names.get(lower);
      if (previous && previous !== key) delete out[previous];
      names.set(lower, key);
      out[key] = value;
    }
  }
  return out;
}

function normalizeHeaderObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(([key, item]) =>
    key && (typeof item === 'string' || typeof item === 'number' || Array.isArray(item))
  );
  return entries.length ? Object.fromEntries(entries) : null;
}

function normalizeHeaderRules(input) {
  const rules = [];
  const add = (host, header) => {
    const normalized = normalizeHeaderObject(header);
    if (!normalized) return;
    rules.push({ host: String(host || '*').trim() || '*', header: normalized });
  };
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      add(item.host ?? item.domain ?? '*', item.header ?? item.headers);
    }
    return rules;
  }
  if (!input || typeof input !== 'object') return rules;
  const direct = normalizeHeaderObject(input);
  if (direct) {
    add('*', direct);
    return rules;
  }
  for (const [host, header] of Object.entries(input)) add(host, header);
  return rules;
}

function headerRulesFromConfig(config) {
  const rules = [];
  if (!config || typeof config !== 'object') return rules;
  if (config.header) rules.push(...normalizeHeaderRules({ '*': config.header }).map(rule => ({ ...rule, host: '*' })));
  rules.push(...normalizeHeaderRules(config.headers));
  rules.push(...normalizeHeaderRules(config.settings && config.settings.headers));
  return rules;
}

function hostMatches(pattern, host, hostname) {
  const raw = String(pattern || '').trim().toLowerCase();
  if (!raw) return false;
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  for (let part of parts) {
    part = part.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '');
    if (part === '*') return true;
    const re = new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
    if (re.test(hostname) || (part.includes(':') && re.test(host))) return true;
  }
  return false;
}

function matchHeaderRules(url, rules) {
  let parsed;
  try { parsed = new URL(url); } catch { return {}; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return {};
  const host = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  let merged = {};
  for (const rule of rules || []) {
    if (!rule || !hostMatches(rule.host, host, hostname)) continue;
    merged = mergeHeaders(merged, rule.header);
  }
  return merged;
}

function requestHeaders(url, rules, ...explicit) {
  return mergeHeaders(matchHeaderRules(url, rules), ...explicit);
}

function responseHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name || '').toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    return Array.isArray(value) ? value.join('; ') : String(value || '');
  }
  return '';
}

function normalizeCharset(label) {
  const value = String(label || '').trim().toLowerCase().replace(/^['"]|['"]$/g, '');
  if (!value) return '';
  if (/^(?:gb2312|gbk|gb_2312-80|cp936|x-gbk)$/.test(value)) return 'gbk';
  if (/^(?:utf8|utf-8)$/.test(value)) return 'utf-8';
  if (/^(?:utf16le|utf-16le)$/.test(value)) return 'utf-16le';
  if (/^(?:utf16be|utf-16be)$/.test(value)) return 'utf-16be';
  return value;
}

function sniffCharset(buffer) {
  if (!buffer?.length) return '';
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le';
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be';
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1]
    || /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head)?.[1]
    || /<\?xml[^>]+encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1];
  return normalizeCharset(meta);
}

function decodeText(input, headers, options = {}) {
  const buffer = Buffer.isBuffer(input)
    ? input
    : input instanceof Uint8Array ? Buffer.from(input) : Buffer.from(String(input ?? ''), 'utf8');
  if (!buffer.length) return '';
  let encoding = normalizeCharset(options.encoding || '')
    || normalizeCharset(/charset\s*=\s*["']?([^;"'\s]+)/i.exec(responseHeader(headers, 'content-type'))?.[1])
    || sniffCharset(buffer);
  if (!encoding) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, '');
    } catch {
      encoding = 'gbk';
    }
  }
  let decoder;
  try { decoder = new TextDecoder(encoding, { fatal: false }); }
  catch { decoder = new TextDecoder('utf-8', { fatal: false }); }
  return decoder.decode(buffer).replace(/^\uFEFF/, '');
}

/* ================================================================
 * HTTP client (redirects, gzip/deflate/br, timeout, size cap)
 * ================================================================ */
function httpRequest(targetUrl, opts = {}) {
  const isGet = (opts.method || 'GET').toUpperCase() === 'GET';
  const retryOnTimeout = opts.retryOnTimeout === true;

  const single = (pinnedLookup, timeoutOverride) => new Promise((resolve, reject) => {
    let redirects = 0;
    const timeoutMs = timeoutOverride || opts.timeout || HTTP_TIMEOUT;

    const attempt = (u) => {
      if (opts.signal?.aborted) return reject(opts.signal.reason);
      let parsed;
      try {
        parsed = new URL(u);
      } catch (e) {
        return reject(new Error('无效地址: ' + u));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return reject(new Error('仅支持 http/https: ' + u));
      }
      // refuse fetches aimed at our own gateway/backend ports from config-driven
      // code (self-amplification loops); other loopback targets are legitimate in
      // this product (local subscriptions and local spiders are common)
      const isLoopback = /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(parsed.hostname);
      const selfPort = localPorts.has(parsed.port);
      if (((isLoopback && selfPort) || require('../transport').socketPath(parsed)) && !opts.allowLoopback) {
        return reject(new Error('不允许访问本网关服务自身'));
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const headers = mergeHeaders(
        {
          'User-Agent': UA_DEFAULT,
          'Accept': '*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Accept-Encoding': 'gzip, deflate'
        },
        matchHeaderRules(u, opts.headerRules),
        opts.headers
      );
      const reqOpts = {
        method: opts.method || 'GET',
        signal: opts.signal,
        headers,
        rejectUnauthorized: false,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
        ...(retryOnTimeout ? { retryOnTimeout: true, timeout: timeoutMs } : {})
      };
      if (pinnedLookup) reqOpts.lookup = pinnedLookup;
      if (parsed.hostname && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname) && !parsed.hostname.includes(':')) {
        reqOpts.servername = parsed.hostname;
      }
      const req = require('../transport').request(parsed, reqOpts, (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (++redirects > MAX_REDIRECTS) return reject(new Error('重定向次数过多'));
          let next;
          try {
            next = new URL(res.headers.location, u).href;
          } catch (e) {
            return reject(new Error('重定向地址无效'));
          }
          if ((opts.method || 'GET') !== 'GET' && (status === 301 || status === 302 || status === 303)) {
            opts = { ...opts, method: 'GET', body: null };
          }
          return attempt(next);
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) {
            req.destroy();
            return reject(new Error('响应过大 (>8MB)'));
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (size > MAX_BODY) return;
          decodeBody(Buffer.concat(chunks), res.headers['content-encoding']).then(
            body => resolve({ statusCode: status, headers: res.headers, body, finalUrl: u }), reject);
        });
        res.on('error', (e) => reject(e));
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('请求超时 (' + Math.round(timeoutMs / 1000) + 's)'));
      });
      req.on('error', (e) => reject(e));
      if (opts.body != null) req.write(opts.body);
      req.end();
    };

    attempt(targetUrl);
  });

  return single(null).catch(async (firstErr) => {
    // 网络类瞬时故障两层自救（GET 幂等才重试；POST 不重试避免重复提交）
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { throw firstErr; }
    const host = parsed.hostname;
    const isLoopback = /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(host);
    const flaky = firstErr && (
      ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(firstErr.code)
      || /请求超时|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(firstErr.message || '')));
    if (opts.signal?.aborted || !isGet || !flaky || isLoopback || require('../transport').socketPath(parsed)) throw firstErr;
    const retryTimeout = Math.min(opts.timeout || HTTP_TIMEOUT, 10000);
    const stillFlaky = (e) => e && (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(e.code)
      || /请求超时|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(e.message || '')));

    // 第一层：同址原样重试（换一条全新连接）。Clash TUN/代理环境两类高发
    // 故障都在此收敛：① keep-alive 池化 socket 被 TUN 闲置掐死后复用即
    // 「socket hang up」——新连接立即痊愈；② fake-ip 模式下 dns.lookup 只
    // 回一个假 IP，第二层的多 A 轮换整层失效（candidates<=1 直接抛），
    // 同址重试是该场景唯一自救。~400ms 退避躲过节点切换/连接清理窗口
    let lastErr = firstErr;
    if (!opts.noRetry) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        return await single(null, retryTimeout);
      } catch (e2) {
        if (!stillFlaky(e2)) throw e2;   // 非线路类错误（如响应过大）不再自救
        lastErr = e2;
      }
    }

    // 第二层：多 A 记录轮换。多 A 记录轮询的站点某条线路死亡时，dns.lookup
    // 只拿到一条 → 请求整段黑超（实测 aowu.json 在网关进程稳定 15s 超时、
    // 同刻直连探测全部可达），换其余解析结果重试
    if (opts.noIpRotate || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw lastErr;
    let addrs = [];
    try { addrs = await dns.promises.lookup(host, { all: true }); } catch (e) { /* 维持原错 */ }
    const candidates = addrs.filter((a) => a && a.family === 4).slice(0, 2);
    if (candidates.length <= 1) throw lastErr;
    for (const a of candidates) {
      try {
        return await single((_host, _opts, cb) => cb(null, a.address, a.family), retryTimeout);
      } catch (e2) {
        lastErr = e2;
        if (!stillFlaky(e2)) throw e2;   // 非线路类错误（如响应过大）不再轮换
      }
    }
    throw lastErr;
  });
}

/**
 * 有界读取：用于直播线路体检和播放页首屏识别。
 * 与 httpRequest 共用 transport/重定向/自访问保护，但在读到上限后立即断开，
 * 不会把不会结束的直播流整条拉完。
 */
function httpProbe(targetUrl, opts = {}) {
  const timeoutMs = Math.max(500, Number(opts.timeout) || 8000);
  const maxBytes = Math.max(1, Math.min(Number(opts.maxBytes) || 65536, MAX_BODY));
  const maxRedirects = Math.max(0, Math.min(Number(opts.maxRedirects ?? 4) || 0, MAX_REDIRECTS));
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeReq = null;
    let activeRes = null;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeReq = null;
      activeRes = null;
      resolve(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const req = activeReq, res = activeRes;
      activeReq = null;
      activeRes = null;
      try { if (res && !res.destroyed) res.destroy(); } catch {}
      try { if (req && !req.destroyed) req.destroy(); } catch {}
      reject(error);
    };
    const onAbort = () => fail(opts.signal?.reason || new Error('请求已取消'));
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => fail(new Error('请求超时 (' + Math.round(timeoutMs / 1000) + 's)')), timeoutMs);

    const attempt = (u, redirects) => {
      if (settled) return;
      let parsed;
      try { parsed = new URL(u); } catch { return fail(new Error('无效地址: ' + u)); }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail(new Error('仅支持 http/https: ' + u));
      }
      const isLoopback = /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(parsed.hostname);
      const selfPort = localPorts.has(parsed.port);
      if (((isLoopback && selfPort) || require('../transport').socketPath(parsed)) && !opts.allowLoopback) {
        return fail(new Error('不允许访问本网关服务自身'));
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) return fail(new Error('请求超时'));
      const headers = mergeHeaders(
        {
          'User-Agent': UA_DEFAULT,
          'Accept': '*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Accept-Encoding': 'identity'
        },
        matchHeaderRules(u, opts.headerRules),
        opts.headers
      );
      const reqOpts = {
        method: 'GET',
        headers,
        agent: false,
        rejectUnauthorized: false,
        signal: opts.signal
      };
      if (parsed.hostname && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname) && !parsed.hostname.includes(':')) {
        reqOpts.servername = parsed.hostname;
      }

      const req = require('../transport').request(parsed, reqOpts, (res) => {
        if (settled) { try { res.destroy(); } catch {} return; }
        activeRes = res;
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= maxRedirects) return fail(new Error('重定向次数过多'));
          let next;
          try { next = new URL(res.headers.location, u).href; } catch { return fail(new Error('重定向地址无效')); }
          activeRes = null;
          return attempt(next, redirects + 1);
        }

        if (typeof opts.stopOnHeaders === 'function') {
          let stop = false;
          try {
            stop = !!opts.stopOnHeaders({
              statusCode: status,
              headers: res.headers,
              finalUrl: u
            });
          } catch {}
          if (stop) {
            const value = {
              statusCode: status,
              headers: res.headers,
              body: Buffer.alloc(0),
              finalUrl: u,
              truncated: false,
              stoppedOnHeaders: true
            };
            finish(value);
            try { res.destroy(); } catch {}
            return;
          }
        }

        const chunks = [];
        let size = 0;
        let responseDone = false;
        const complete = (truncated) => {
          if (responseDone || settled) return;
          responseDone = true;
          const raw = Buffer.concat(chunks, size);
          const finishBody = (body) => finish({
            statusCode: status,
            headers: res.headers,
            body,
            finalUrl: u,
            truncated
          });
          const encoding = res.headers['content-encoding'];
          if (!truncated && encoding) {
            decodeBody(raw, encoding).then(finishBody, fail);
          } else {
            finishBody(raw);
          }
        };

        res.on('data', (chunk) => {
          if (responseDone || settled) return;
          const left = maxBytes - size;
          if (left <= 0) {
            complete(true);
            try { res.destroy(); } catch {}
            return;
          }
          const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
          chunks.push(part);
          size += part.length;
          if (size >= maxBytes) {
            complete(true);
            try { res.destroy(); } catch {}
          }
        });
        res.on('end', () => complete(false));
        res.on('error', (error) => { if (!responseDone) fail(error); });
        res.on('aborted', () => { if (!responseDone) fail(new Error('响应提前中断')); });
      });
      activeReq = req;
      req.setTimeout(Math.max(1, deadline - Date.now()), () => req.destroy(new Error('请求超时')));
      req.once('error', fail);
      req.end();
    };

    attempt(targetUrl, 0);
  });
}

module.exports = {
  httpRequest,
  httpProbe,
  decodeText,
  mergeHeaders,
  normalizeHeaderRules,
  headerRulesFromConfig,
  matchHeaderRules,
  requestHeaders,
  UA_DEFAULT,
  endpoints,
  setEndpoints
};
