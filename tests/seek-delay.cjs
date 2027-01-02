'use strict';
// A real mpv host is reading the next chunk at the old position. Delay
// that chunk while the user makes an exact jump to a different part of the file.
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const tr=require('../lib/transport'),gw=require('../main/server'),mpv=require('../main/mpv');
const file=fs.readFileSync(process.argv[2]);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-remote-seek-'));
let delayed=false, released=false, delayedAt=0;
const engine=http.createServer(async (req,res)=>{
  const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
  const start=Number(range[1]),end=Math.min(Number(range[2]||file.length-1),file.length-1);
  if (start>=4*1024*1024 && start<5*1024*1024) {
    delayed=true; delayedAt=performance.now();
    await wait(5500,undefined,{ref:false});released=true;
  }
  if(res.destroyed)return;
  res.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-range':'bytes '+start+'-'+end+'/'+file.length,'content-length':end-start+1});
  res.end(file.subarray(start,end+1));
});
async function main(){
  let host, latest={},error=false,frames=0,ready=0;
  const until=async check=>{
    for(let i=0;i<500;i++){
      if(error) throw Error('player ended during seek');
      if(check())return;
      await wait(20);
    }
    throw Error('Media timeout at '+latest.time);
  };
  try {
    engine.listen(tr.socketPath(tr.ENGINE));await once(engine,'listening');
    await gw.startServer({dataRoot:root});
    host=await mpv.launch('/api/stream?url='+encodeURIComponent(tr.ENGINE+'/spider/mock/proxy/quark/file.mp4'),msg=>{
      if(msg.kind==='state'){latest=msg;if(msg.ready)ready=msg.time;}
      if(msg.kind==='error')error=true;
    },root);
    (async()=>{try {for await(const c of host.frames().body)frames+=c.length;}catch{}})();
    host.control('mute',true);
    host.control('pause',false);
    await until(()=>latest.time>.3 && delayed && frames);
    await wait(150);
    const t=performance.now();
    assert(delayedAt && !released && latest.buffered>0);
    const priorFrames=frames;
    host.control('seek',120);
    await until(()=>ready>=119.95 && ready<121 && frames>priorFrames);
    const elapsed=Math.round(performance.now()-t);
    console.log('Old read is delayed 5500 ms, seek took',elapsed,'ms');
    await until(()=>latest.time>120.5);
    assert(!released,'a stalled previous request must not block the new position');
    host.control('seek',6);
    await until(()=>latest.time>=5.9&&latest.time<8);
    assert(elapsed<3000);
    console.log('PASS stalled read interruption / exact seek / reverse seek');
  } finally {
    host?.close();gw.stopServer();engine.closeAllConnections();engine.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
