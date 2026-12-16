'use strict';

// Single-use, per-player speculation. Charge the whole underlying MiB blocks,
// including the part before an unaligned first byte. A hit doesn't need to
// restart a request, even if the body hasn't arrived yet.
const MiB=1024*1024;
const MAX_GESTURE=10*MiB, MAX_MINUTE=30*MiB;
const FIRST_MS=90, EXTEND_MS=200, EXPIRE_MS=4000;
const now=()=>performance.now();

function createDragPrefetch({find,eligible,open,notify=()=>{},clock=now}) {
  let active=false, candidate=null, held=null, firstTimer, extendTimer, expiry;
  let spent=0;
  const charges=[];
  function reserve(bytes) {
    const time=clock();
    while(charges.length && time-charges[0].time>=60000)charges.shift();
    const available=Math.min(MAX_GESTURE-spent,MAX_MINUTE-charges.reduce((n,x)=>n+x.bytes,0));
    const amount=Math.min(bytes,available);
    if(amount<2*MiB) return 0;
    charges.push({time,bytes:amount});
    spent+=amount;
    return amount;
  }
  function report(action,h,reason) {
    notify({kind:'drag-metrics',action,reason,requested:h.reserved,ready:h.received,
      wasted:action==='discard'?h.received:0});
  }
  function discard(reason) {
    clearTimeout(firstTimer);
    clearTimeout(extendTimer);
    clearTimeout(expiry);
    candidate=null;
    const h=held;
    held=null;
    if(h) {
      h.input?.destroy();
      report('discard',h,reason);
    }
  }
  function cancel(reason='cancel') {
    active=false;
    discard(reason);
  }
  function begin() {
    cancel('new-drag');
    active=true;
    spent=0;
  }
  function move(seconds) {
    if(!active || !Number.isFinite(seconds))return;
    const cue=find(seconds);
    if (cue && candidate?.offset===cue.offset) return;
    if (!cue || !eligible(seconds,cue.offset)) return discard('ineligible');
    discard('moved');
    candidate=cue;
    const base=Math.floor(cue.offset/MiB)*MiB;
    const wanted=Math.min(MAX_GESTURE,Math.ceil((cue.next-base)/MiB+1)*MiB);
    firstTimer=setTimeout(()=>{
      if (!active || candidate!==cue || !eligible(seconds,cue.offset)) return;
      const reserved=reserve(2*MiB);
      if (!reserved)return;
      const h=held={offset:cue.offset,end:base+reserved-1,reserved,received:0};
      h.onFailure=()=>{ if (held===h) discard('failed'); };
      try { h.input=open(cue.offset,h); }
      catch { return discard('failed'); }
      if (h.failed || !h.input.usable) return discard('failed');
      report('start',h,'settled');
      expiry=setTimeout(()=>cancel('expired'),EXPIRE_MS);
    },FIRST_MS);
    extendTimer=setTimeout(()=>{
      const h=held;
      if (!active || candidate!==cue || !h || h.failed || !h.input.usable) return;
      if(!eligible(seconds,cue.offset,true))return discard('ineligible');
      const add=reserve(wanted-h.reserved);
      if(!add)return;
      h.reserved+=add;
      h.end+=add;
      h.expand();
      report('expand',h,'stable');
    },EXTEND_MS);
  }
  function commit(seconds) {
    active=false;
    clearTimeout(firstTimer);
    clearTimeout(extendTimer);
    if (!held || held.failed || !held.input?.usable || find(seconds)?.offset!==held.offset) return discard('different-target');
    held.committed=true;
    report('commit',held,'release');
    // A cached mpv seek may never ask for bytes. Do not pump more data.
    clearTimeout(expiry);
    expiry=setTimeout(()=>discard('not-requested'),1800);
    return true;
  }
  function take(offset) {
    const h=held;
    if (!h?.committed)return;
    if (h.offset!==offset || h.failed || !h.input.usable) {
      discard('different-offset');
      return;
    }
    clearTimeout(expiry);
    held=candidate=null;
    report('hit',h,'matched');
    h.promote();
    return h.input;
  }
  function settled() {
    if (held?.committed) discard('already-buffered');
  }
  function starved() {
    // mpv clears demuxer-cache-duration as soon as the seek is submitted.
    // At that point the pending stream is the requested one, not competition.
    if (active) cancel('low-buffer');
  }
  return {begin,move,commit,take,cancel,settled,starved};
}
module.exports={createDragPrefetch};
