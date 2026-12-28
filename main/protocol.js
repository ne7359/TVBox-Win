'use strict';
const { Readable } = require('node:stream');
const transport = require('../lib/transport');
const ORIGIN = 'tvbox://app';
function trusted(input) {
  try {
    const u = new URL(input);
    return u.protocol === 'tvbox:' && u.host === 'app' && !u.username && !u.password;
  } catch { return false; }
}
// A standard Electron scheme still has a null WHATWG origin in Node.
// Only application documents may invoke privileged IPC. Media, scripts and
// proxied responses on the same scheme are resources, not application pages.
const documents=new Set(['/','/index.html','/settings','/settings.html',
  '/player','/player.html','/website','/website/','/website/index.html']);
function applicationPage(input) {
  return trusted(input) && documents.has(new URL(input).pathname);
}
function applicationFrame(event) {
  const frame=event.senderFrame;
  return !!frame && frame===event.sender?.mainFrame && applicationPage(frame.url);
}
function handleApp(ipc,channel,callback) {
  ipc.handle(channel,(e,...args)=>{
    if (!applicationFrame(e)) throw Error('非应用窗口');
    return callback(e,...args);
  });
}
function register(protocol) {
  protocol.registerSchemesAsPrivileged([{scheme:'tvbox', privileges:{
    standard:true, secure:true, supportFetchAPI:true, corsEnabled:true, stream:true
  }}]);
}
function handle(request) {
  if (!trusted(request.url)) return new Response(null, {status:403});
  const url = new URL(request.url);
  if (url.pathname.startsWith('/_mpv/')) return require('./mpv').frames(url.pathname.slice(6));
  // A bounded first 206 is interpreted as the entire asset by Chromium on
  // custom schemes. Stitch the cached ranges for open-ended playback reads.
  const warmFile = url.searchParams.has('warm') && !url.searchParams.has('hls');
  if (url.pathname === '/api/stream' && !url.searchParams.has('audio_track') &&
      ((url.searchParams.has('playback') && /^bytes=\d+-$/.test(request.headers.get('range') || '')) ||
       (warmFile && request.method === 'GET'))) {
    url.pathname = '/api/stream/continuous';
  }
  const headers = Object.fromEntries(request.headers);
  for (const name of ['host','connection','content-length','transfer-encoding','accept-encoding']) delete headers[name];
  headers['accept-encoding']='identity';
  if (headers.origin && headers.origin !== ORIGIN) return new Response(null,{status:403});
  return new Promise(resolve => {
    const method = request.method;
    const req = transport.request(transport.GATEWAY + url.pathname + url.search, { method, headers }, res => {
      const out = {...res.headers};
      for (const name of ['connection','transfer-encoding','keep-alive','access-control-allow-origin']) delete out[name];
      if (out.location) {
        try {
          const next = new URL(out.location, request.url);
          if (transport.socketPath(next)) out.location = ORIGIN + next.pathname + next.search;
        } catch {}
      }
      const empty = method === 'HEAD' || [204,205,304].includes(res.statusCode);
      if (empty) res.resume();
      try {
        resolve(new Response(empty ? null : Readable.toWeb(res,{strategy:{highWaterMark:4}}), { status:res.statusCode, headers:out }));
      } catch {
        res.destroy();
        resolve(new Response('Invalid response',{status:502}));
      }
    });
    const cancel = () => req.destroy();
    req.on('error', () => resolve(new Response('Request failed', {status:502})));
    req.on('close', () => request.signal.removeEventListener('abort', cancel));
    request.signal.addEventListener('abort', cancel, {once:true});
    if (request.signal.aborted) return cancel();
    if (request.body) Readable.fromWeb(request.body).on('error',cancel).pipe(req);
    else req.end();
  });
}
function install(session) {
  session.protocol.handle('tvbox', handle);
  // Some bundled spiders return absolute imageProxy and artwork URLs.
  session.webRequest.onBeforeRequest({urls:['http://tvbox-engine.invalid/*','http://tvbox-gateway.invalid/*']},
    ({url}, cb) => {
      const u = new URL(url);
      cb({redirectURL: ORIGIN + u.pathname + u.search});
    });
}
module.exports = { ORIGIN, trusted, applicationPage, applicationFrame, handleApp, register, handle, install };
