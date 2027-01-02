'use strict';
// Chromium compatibility mode. FFmpeg stdin cannot seek. For indexed MKV
// restart the pipe at the preceding cue, prepending the original stream header.
// Original cluster timestamps keep the MSE timeline and PCM offsets absolute.
const {pipeline} = require('node:stream');
const transport = require('../../lib/transport');
const {elements, children, item} = require('../../lib/media/ebml');
const {readHeader}=require('./seek-index');
const {fetchByteRange} = require('../../lib/media-inspector');

async function cueInput(url, seconds) {
  const head=await fetchByteRange(url,{},0,256*1024-1);
  const {segment,index,scale,video}=readHeader(head,Number.MAX_SAFE_INTEGER) || {};
  if (!segment) return;
  let cluster;
  for(const e of children(head,segment)) {
    if(e.id===0x1f43b675) {cluster=e.p;break;}
  }
  if(!cluster || index>=segment.end) return;
  const buf=await fetchByteRange(url,{},index,index+1024*1024-1);
  const cues=elements(buf).next().value;
  if(cues?.id!==0x1c53bb6b) return;
  let offset;
  for(const point of children(buf,cues)) {
    if(point.id!==0xbb) continue;
    const time=item(buf,point,0xb3)?.number()*scale/1e9;
    if(time>seconds) break;
    if(!Number.isFinite(time)) continue;
    for(const track of children(buf,point)) {
      if (track.id!==0xb7 || item(buf,track,0xf7)?.number()!==video) continue;
      const n=segment.start+item(buf,track,0xf1)?.number();
      if(Number.isSafeInteger(n) && n>=cluster && n<segment.end) offset=n;
    }
  }
  if(!offset || offset===cluster) return;
  const prefix=Buffer.from(head.subarray(0,cluster));
  prefix.fill(255,segment.start-segment.size,segment.start);
  prefix[segment.start-segment.size]=255 >>> (segment.size-1);
  return {prefix,offset};
}
async function feedDecoder(child,url,position) {
  const input=child.stdin;
  let req;
  const stop=()=>req?.destroy();
  input.on('error',stop);
  input.on('close',stop);
  child.once('exit',stop);
  try {
    const direct=url.replace('/api/stream/continuous?', '/api/stream?');
    const entry=position>0 ? await cueInput(direct,position).catch(()=>null) : null;
    if(input.destroyed || child.killed) return;
    req=transport.get(url,{headers:{range:'bytes='+(entry?.offset || 0)+'-'}},res=>{
      const range=/^bytes (\d+)-/.exec(res.headers['content-range'] || '');
      const valid=res.statusCode===206 ? Number(range?.[1])===(entry?.offset||0) :
        !entry && res.statusCode===200;
      if (input.destroyed || !valid) {
        res.destroy(); input.destroy(); return;
      }
      if(entry) input.write(entry.prefix);
      pipeline(res,input,()=>{});
    });
    req.on('error',()=>input.destroy());
  } catch { input.destroy(); }
}
module.exports={feedDecoder};
