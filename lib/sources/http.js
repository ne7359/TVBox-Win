'use strict';
const http = require('http');
const https = require('https');
const zlib = require('zlib');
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

/* ================================================================
 * HTTP client (redirects, gzip/deflate/br, timeout, size cap)
 * ================================================================ */
function httpRequest(targetUrl, opts = {}) {
  const isGet = (opts.method || 'GET').toUpperCase() === 'GET';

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
      const headers = {
        'User-Agent': UA_DEFAULT,
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate',
        ...(opts.headers || {})
      };
      const reqOpts = {
        method: opts.method || 'GET',
        signal: opts.signal,
        headers,
        rejectUnauthorized: false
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
        res.on('end', async () => {
          let body = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          // 异步解压：同步 zlib 在 1~8MB 响应上是 10~100ms 的主进程事件循环
          // 冻结（本引擎与播放代理/托盘共用主进程），点浏览时表现为点击卡顿
          const zdec = (fn) => new Promise((res2, rej2) => zlib[fn](body, (e2, out2) => e2 ? rej2(e2) : res2(out2)));
          try {
            if (enc === 'gzip' || enc === 'x-gzip') body = await zdec('gunzip');
            else if (enc === 'deflate') body = await zdec('inflate');
            else if (enc === 'br') body = await zdec('brotliDecompress');
          } catch (e) { /* keep raw body */ }
          resolve({ statusCode: status, headers: res.headers, body, finalUrl: u });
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

module.exports = { httpRequest, UA_DEFAULT, endpoints, setEndpoints };
