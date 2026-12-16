'use strict';
// Offline A/B. Pass a fast-start MP4 (120 s, 2048 kbit/s CBR + silent AAC).
// Only the media input is synthetic. Both players decode the same data with
// identical byte availability. The baseline uses mpv's stock refill target.
const fs=require('node:fs'),assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {setTimeout:delay}=require('node:timers/promises');
const tr=require('../lib/transport');
const refill=require('../main/gateway/rebuffer');
const mpv=require('../main/mpv');
const file=fs.readFileSync(process.argv[2]);
const duration=90, startup=1024*1024, rate=160*1024;
const original=tr.get,policy=refill.createRebuffer;
let began,available=startup;
const sessions=[];
tr.get=(url,opts,respond)=>{
  assert.equal(new URL(url).origin,tr.GATEWAY);
  let pos=Number(/bytes=(\d+)-/.exec(opts.headers.range)[1]);
  assert(pos<file.length);
  const stream=new PassThrough();
  stream.statusCode=206;
  stream.headers={'content-range':'bytes '+pos+'-'+(file.length-1)+'/'+file.length};
  const push=()=>{
    if(stream.destroyed)return;
    if(pos<available){
      stream.write(file.subarray(pos,available));
      pos=available;
    }
    if (pos===file.length)stream.end();
  };
  const timer=setInterval(push,50);
  stream.once('close',()=>clearInterval(timer));
  setImmediate(()=>{respond(stream);push();});
  return stream;
};
async function attach(active) {
  const s={active,stalls:0,wait:0,frames:0,changes:[]};
  sessions.push(s);
  refill.createRebuffer=active ? policy : ()=>({state(){},pause(){},reset(){}});
  s.host=await mpv.launch('/api/stream?url='+encodeURIComponent(tr.ENGINE+'/spider/mock/proxy/baidu/file.mp4'),msg=>{
    if(msg.kind==='state'){
      s.ready ||= msg.ready;
      if(began && msg.waiting && !s.since){s.since=performance.now();s.stalls++;}
      if(!msg.waiting && s.since){s.wait+=performance.now()-s.since;s.since=0;}
      s.pos=msg.time;
      s.buffer=msg.buffered;
    }
    if(msg.kind==='refill')s.changes.push(msg.ok?msg.seconds:-1);
    if(msg.kind==='error')s.failed=true;
  },require('os').tmpdir());
  s.host.control('mute',true);
  (async()=>{try{for await(const chunk of s.host.frames().body)s.frames+=chunk.byteLength;}catch{}})();
}
async function test(){
  await attach(false);
  await attach(true);
  for(let i=0;i<160 && sessions.some(s=>!s.ready);i++)await delay(50);
  assert(sessions.every(s=>s.ready),'init');
  began=performance.now();
  for (const s of sessions)s.host.control('pause',false);
  while((performance.now()-began)<duration*1000){
    available=Math.min(file.length,startup+Math.floor((performance.now()-began)*rate/1000));
    await delay(50);
    assert(!sessions.some(s=>s.failed),'playback interrupted');
  }
  for (const s of sessions){
    if(s.since)s.wait+=performance.now()-s.since;
    const {active,pos,stalls,wait,buffer,changes}=s;
    console.log(JSON.stringify({active,seconds:duration,rate,available,pos,stalls,waitMs:Math.round(wait),buffer,changes}));
    assert(s.frames>0&&pos>30);
  }
  assert(sessions[1].changes.some(x=>x>=4)&&!sessions[1].changes.includes(-1));
  assert(sessions[1].stalls < sessions[0].stalls);
}
test().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  for(const s of sessions)s.host?.close();
  tr.get=original;refill.createRebuffer=policy;
});
