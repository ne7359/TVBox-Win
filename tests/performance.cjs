'use strict';
// Sample actual canvas deliveries, not the demuxer's nominal frame number.
// Run in the packaged UI with the existing no-TCP synthetic upstream.
module.exports=async function measure(player,fps) {
  const wc=player.webContents;
  wc.setBackgroundThrottling(false);
  const run=script=>wc.executeJavaScript(script,true);
  const size=await run('(async()=>{'+
    'const v=document.querySelector("video"), c=document.querySelector(".mpv-output");'+
    'for(const item of [v,c]){item.style.width=Math.ceil(3840/devicePixelRatio)+"px";item.style.height=Math.ceil(2160/devicePixelRatio)+"px";}'+
    'for(let i=0;i<100 && (c.width!==3840||c.height!==2160);i++)await new Promise(r=>setTimeout(r,50));'+
    'return [v.videoWidth,v.videoHeight,c.width,c.height];})()');
  if(size.join()!=='3840,2160,3840,2160')throw Error('Expected 4K source and target, got '+size);
  await new Promise(r=>setTimeout(r,1100));
  const duration=Math.min(60000,Math.max(10000,Number(process.env.TVBOX_BENCH_MS)||10000));
  const cpu=process.cpuUsage();
  const result=await run('('+sample.toString()+')('+duration+')');
  const delta=process.cpuUsage(cpu);
  result.mainCpuCores=+((delta.user+delta.system)/1000/result.elapsedMs).toFixed(3);
  result.sourceFps=fps;
  result.deliveredFps=+(result.frames*1000/result.elapsedMs).toFixed(2);
  result.size=size;
  console.log('BENCHMARK '+JSON.stringify(result));
  if(!result.alive || !result.frames || result.reportedDrops<0 || result.mediaSec<duration*0.00085)throw Error('Playback stalled');
};
async function sample(duration) {
  const v=document.querySelector('video');
  const c=document.querySelector('.mpv-output');
  const frames=[], start=performance.now(), before=v.getVideoPlaybackQuality(), time=v.currentTime;
  let done=false,id;
  function frame(now) {
    frames.push(now);
    queueMicrotask(()=>{if(!done) id=v.requestVideoFrameCallback(frame);});
  }
  id=v.requestVideoFrameCallback(frame);
  await new Promise(r=>setTimeout(r,duration));
  done=true;
  v.cancelVideoFrameCallback(id);
  const elapsedMs=Math.round(performance.now()-start),q=v.getVideoPlaybackQuality();
  const gaps=frames.slice(1).map((t,i)=>t-frames[i]).sort((a,b)=>a-b);
  const pct=f=>+(gaps[Math.floor((gaps.length-1)*f)]||0).toFixed(1);
  const stats=document.querySelector('#playInfo').innerText.split('\n');
  return {elapsedMs,frames:q.totalVideoFrames-before.totalVideoFrames,mediaSec:+(v.currentTime-time).toFixed(3),
    reportedDrops:q.droppedVideoFrames-before.droppedVideoFrames,p95ms:pct(.95),maxGapMs:pct(1),
    gapsOver80:gaps.filter(ms=>ms>80).length,alive:c.isConnected && !v.ended && !v.paused,
    decoder:stats.find(s=>s.includes('libmpv')),path:c.dataset.surface||'rgbx'};
}
