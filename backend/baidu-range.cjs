'use strict';
const {createHash}=require('node:crypto');
const {once}=require('node:events');

// The desktop gateway already orders, retries and caches bounded ranges.
// Avoid another disk-backed 1 MiB block queue on verified Baidu MKV streams.
const sessions=new Map();
// Keep the same upper bound as the engine's Baidu download pool. New and
// retiring requests share the pool, even while a seek replaces the old pipe.
const pool={keepAlive:true,maxSockets:16,maxFreeSockets:16,maxTotalSockets:16,timeout:15000};
const httpAgent=new (require('node:http').Agent)(pool);
const httpsAgent=new (require('node:https').Agent)(pool);
function remember(key,info) {
  sessions.delete(key);
  if (sessions.size>=64) sessions.delete(sessions.keys().next().value);
  sessions.set(key,info);
}
async function stream(client,request,reply,url,options,legacy) {
  const {range}=request.headers;
  const r=/^bytes=(\d+)-(\d+)$/.exec(range||'');
  if (request.method!=='GET' || !r || !options.key ||
      !/^\/spider\/[^/]+\/(?:\d+\/)?proxy\/baidu\//i.test(request.url)) return legacy();
  const start=Number(r[1]), end=Number(r[2]);
  if (!Number.isSafeInteger(end) || start>end || end-start>=4*1048576) return legacy();
  let parsed;
  try { parsed=new URL(url); } catch {return legacy();}
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password ||
      !/(^|\.)(baidupcs|baidu)\.com$/i.test(parsed.hostname)) return legacy();
  const key=createHash('sha256').update(String(options.key)).update('\0').update(url).digest('hex');
  const prior=sessions.get(key);
  if (prior?.disabled || (!prior && start!==0) || (start===0 && end<3)) return legacy();
  const ctrl=new AbortController();
  let body;
  const cancel=()=>{ctrl.abort();body?.destroy();};
  const raw=reply.raw;
  if (raw.destroyed) return;
  raw.once('close',cancel);
  const began=performance.now();
  function fallback() {
    raw.off('close',cancel);
    body?.destroy();
    if (raw.destroyed || ctrl.signal.aborted) return;
    remember(key,{disabled:true});
    return legacy();
  }
  let upstream;
  try {
    upstream=await client.get(url,{
      headers:{...options.headers,Range:range,'Accept-Encoding':'identity'},
      httpAgent,httpsAgent,timeout:8000,signal:ctrl.signal,responseType:'stream',maxRedirects:0,
      decompress:false,validateStatus:()=>true
    });
    body=upstream.data;
    if (raw.destroyed || ctrl.signal.aborted) {body.destroy();return;}
    if ([429,503,401,403,404,416].includes(upstream.status)) {
      body.destroy();
      raw.off('close',cancel);
      return reply.code(upstream.status).send();
    }
    const h=upstream.headers;
    const cr=/^bytes (\d+)-(\d+)\/(\d+)$/i.exec(h['content-range']||'');
    const total=Number(cr?.[3]);
    if (upstream.status!==206 || !Number.isSafeInteger(total) || total<=start ||
        Number(cr[1])!==start || Number(cr[2])!==Math.min(end,total-1) ||
        Number(h['content-length'])!==Number(cr[2])-start+1 ||
        (h['content-encoding'] && h['content-encoding']!=='identity')) return fallback();
    if (prior && (prior.total !== total || (prior.etag && prior.etag!==h.etag) ||
        (prior.modified && prior.modified!==h['last-modified']))) {
      body.destroy();
      raw.off('close',cancel);
      return reply.code(412).send();
    }
    if (!prior) {
      // A nonzero prefix requires the engine's normal container detection.
      // Peek whole chunks instead of splitting the first one: callers that read
      // one chunk at a time must still receive the upstream chunk boundaries.
      const chunks=[];
      let headLength=0;
      while (headLength<4) {
        let chunk=body.read();
        if (chunk===null) {
          if (body.readableEnded) break;
          await once(body,'readable',{signal:ctrl.signal});
          continue;
        }
        if (!Buffer.isBuffer(chunk)) chunk=Buffer.from(chunk);
        if (!chunk.length) continue;
        chunks.push(chunk);
        headLength+=chunk.length;
      }
      const prefix=chunks.length===1 ? chunks[0] : Buffer.concat(chunks);
      if (prefix.length<4 || prefix.readUInt32BE()!==0x1a45dfa3) return fallback();
      for (let i=chunks.length-1;i>=0;i--) body.unshift(chunks[i]);
      remember(key,{total,etag:h.etag,modified:h['last-modified']});
    }
  } catch {
    if (ctrl.signal.aborted || raw.destroyed) {body?.destroy();return;}
    if (!prior) return fallback();
    raw.off('close',cancel);
    body?.destroy();
    return reply.code(502).send();
  }
  const h=upstream.headers;
  reply.code(206);
  for (const field of ['content-type','content-length','content-range','etag','last-modified']) {
    if (h[field]) reply.header(field,h[field]);
  }
  reply.header('accept-ranges','bytes');
  reply.header('x-tvbox-range-ms',String(Math.round(performance.now()-began)));
  reply.header('x-tvbox-reused',upstream.request?.reusedSocket?'1':'0');
  body.once('end',()=>raw.off('close',cancel));
  return reply.send(body);
}
module.exports={stream};
