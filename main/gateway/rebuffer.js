'use strict';

// Never pause playback ourselves. Raise mpv's refill target only after it
// has stopped twice within 30 seconds. The normal target is restored on
// seeks, manual pauses, an extended wait or sustained uninterrupted playback.
function createRebuffer(set,clock=()=>performance.now()) {
  let paused=true, waiting=false, target=0, since=0, previous=-Infinity;
  const update=n=>{if(target!==n){target=n;set(n);}};
  function reset() {
    previous=-Infinity;
    waiting=false;
    update(0);
  }
  function state({waiting:empty,time,duration,buffered}) {
    if (paused || !Number.isFinite(duration) || !Number.isFinite(time) || duration<=0 ||
        duration-time<10) return reset();
    const now=clock();
    if (empty!==waiting) {
      waiting=empty;
      since=now;
      if (empty) {
        if (now-previous<=30000) update(target===0 ? 4 : 6);
        previous=now;
      }
    }
    if (waiting && target && now-since>=8500) update(0);
    if (!waiting && (buffered>=12 || now-since>=30000)) reset();
  }
  return {state,reset,pause(value){paused=value;if(paused)reset();}};
}
module.exports={createRebuffer};
