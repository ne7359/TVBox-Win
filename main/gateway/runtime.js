const { ENGINE, GATEWAY } = require('../../lib/transport');
const fs = require('fs');
const path = require('path');
const { redact, createStreamStats } = require('../diagnostics');
const { BACKEND_URL } = require('../backend-bridge');

const runtime = {
  dataRoot: '.', streamBytes: 0,
  streamStats: createStreamStats(stats => console.log('[Stream] ' + JSON.stringify(stats)))
};
const gatewayURL = () => GATEWAY;

function streamURL(target, headers, continuous = false) {
  const route = continuous ? '/api/stream/continuous' : '/api/stream';
  return gatewayURL() + route + '?url=' + encodeURIComponent(target) + '&headers=' + encodeURIComponent(headers || '{}');
}

/** 内置站点在站点名后带类型编号，网盘代理与 MPD/HLS 分片必须分开。 */
function isBackendProxyStreamUrl(u) {
  try {
    const p = new URL(u);
    return (p.origin === ENGINE || p.origin === GATEWAY) && /^\/spider\/[^/]+\/(?:\d+\/)?proxy\/(?!mpd\/|seg\/|hls\/|cenc\/)/i.test(p.pathname);
  } catch (e) { return false; }
}

const CONT_DEBUG = process.env.TVBOX_STREAM_DEBUG === '1';
function streamDebug(msg) {
  if (!CONT_DEBUG) return;
  try {
    const dir = path.join(runtime.dataRoot, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'stream-debug.log'), '[' + new Date().toISOString() + '] ' + redact(msg) + '\n');
  } catch {}
}
function contDbg(msg) { streamDebug('[cont] ' + msg); }

module.exports = {
  BACKEND_URL, runtime,
  gatewayURL, streamURL, isBackendProxyStreamUrl, streamDebug, CONT_DEBUG, contDbg
};
