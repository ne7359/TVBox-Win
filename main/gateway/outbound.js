'use strict';
const { once } = require('node:events');
const transport = require('../../lib/transport');
const { network, external } = require('../../lib/network-paths');
const { streamDebug } = require('./runtime');
const { decodeBody } = require('../../lib/response-body');

// libmpv 自行请求公开清单。虚拟地址环境和近期必须换路的站点直接交给网关。
function needsGateway(hostname) {
  if (typeof hostname !== 'string' || !external(hostname)) return false;
  const [first] = network.plan(hostname);
  return !first || network.fake || first.kind !== 'system';
}

// HLS 走 libmpv 还是网关(Chromium)：
// - 首选路是系统代理：把代理地址传给 mpv(http-proxy)，仍走 libmpv；
// - 首选路是物理/虚拟网卡：mpv 无法绑网卡，留网关按选路策略取流；
// - 首选路是系统（跟随系统模式或无网卡候选）：libmpv 直连。
function nativeHlsPlan(hostname) {
  if (typeof hostname !== 'string' || !external(hostname)) return { mode: 'native' };
  const [first] = network.plan(hostname);
  if (!first) return { mode: 'gateway', reason: 'no-physical' };
  if (first.kind === 'proxy') return { mode: 'native', proxy: first.id };
  if (first.kind === 'interface' || first.kind === 'virtual') return { mode: 'gateway', reason: first.kind };
  return { mode: 'native', tun: !!network.fake };
}

async function readPlaylist(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw Error('HLS playlist too large');
    chunks.push(chunk);
  }
  // 播放前必须先读完整张清单。只对清单解压，压缩前后都限制在 2 MiB。
  const decoded = await decodeBody(Buffer.concat(chunks), response.headers['content-encoding'], 2 * 1024 * 1024);
  const body = decoded.toString('utf8').trimStart();
  if (!/^#EXTM3U(?:\s|$)/.test(body)) throw Error('Invalid HLS playlist');
  return body;
}

function open(target, options, limit) {
  return new Promise((resolve,reject) => {
    const req = transport.request(target.href, options, resolve);
    // Node 的 socket 空闲计时不覆盖查 DNS 和代理握手。
    const timer = setTimeout(() => req.destroy(Error('upstream connect timeout')), limit);
    req.once('response', () => clearTimeout(timer));
    req.once('error', e => { clearTimeout(timer); reject(e); });
    req.once('timeout', () => req.destroy(Error('upstream timeout')));
    req.end();
  });
}

// 直接用播放器要读的 GET 做判断。没有把响应交付给播放器之前才允许换路。
async function requestStream(target, options, { group, kind, tag, preload }, paths = network) {
  const host = target.hostname;
  const internal = transport.socketPath(target);
  if (!internal && external(host)) await paths.checkProxy();
  const plan = paths.plan(internal ? '' : host, group);
  if (!plan.length) throw Object.assign(
    Error('仅物理网卡直连模式下没有可用物理网卡'),{code:'ENETUNREACH'});
  // 推测请求不与当前播放争用重试，也不改变站点的前台选路记录。
  const routes = preload ? plan.slice(0, 1) : plan;
  for (const [i,route] of routes.entries()) {
    options.signal.throwIfAborted();
    const last = i === routes.length-1;
    const timeout = last ? options.timeout : Math.min(4500,options.timeout,Math.floor(40000/routes.length));
    let response;
    try {
      const connection = { ...options, ...paths.options(route,target.protocol==='https:'), timeout };
      response = await open(target, connection, timeout);
      const status = response.statusCode;
      streamDebug(tag+' path='+route.kind+' attempt='+(i+1)+'/'+routes.length+' status='+status);
      // HTTP 错误是站点响应不是连接失败：直接交付，不换路、不切回 TUN。
      // 清单内容无效（HTML 冒充等）仍在下面抛错换路，那是内容问题。
      if (status!==200 && status!==206) return { response };

      const type = response.headers['content-type'] || '';
      const playlist = kind==='playlist' || /mpegurl/i.test(type) || /\.m3u8$/i.test(target.pathname);
      let body;
      if (playlist) {
        body = await readPlaylist(response);
      } else {
        if (kind==='asset' && /text\/html/i.test(type)) throw Error('Unexpected HTML for HLS media');
        if (!response.readableLength && !response.readableEnded) await once(response,'readable');
        if (!response.readableLength) throw Error('Empty stream');
        response.setTimeout(options.timeout);
        response.once('error', () => {
          if (!preload && !internal && !options.signal.aborted) paths.reject(host,route,group,true);
        });
      }
      if (!preload && !internal) paths.accept(host,route,group);
      // 只在原地址、同一网络路径单次请求，不复用换路逻辑或跟随额外重定向。
      const readRange = kind === 'asset' && !internal && !options.headers?.range
        ? (start, end, etag, signal) => open(target, {
          ...connection, signal, timeout:5000, headers:{...connection.headers,
            range:'bytes=' + start + '-' + end, 'if-range':etag, 'accept-encoding':'identity'}
        }, 5000) : null;
      return { response, body, readRange };
    } catch (error) {
      response?.destroy();
      if (options.signal.aborted) throw error;
      if (!preload && !internal) paths.reject(host,route,group);
      streamDebug(tag+' path='+route.kind+' failed='+(error.code || error.name));
      if (last) throw error;
    }
  }
}

module.exports = { needsGateway, nativeHlsPlan, requestStream };
