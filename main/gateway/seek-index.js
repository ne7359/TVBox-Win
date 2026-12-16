'use strict';
const { elements, children, item } = require('../../lib/media/ebml');

const HEAD_BYTES = 256 * 1024;
const INDEX_BYTES = 2 * 1024 * 1024;
const MAX_POINTS = 50000;

// Offsets in SeekHead and Cues are relative to the Segment's data. Times
// are in TimestampScale units. Never use a time/file-size ratio on VBR data.
function readHeader(buf, total) {
  if (buf.length < 4 || buf.readUInt32BE(0) !== 0x1a45dfa3) return;
  let segment;
  for (const el of elements(buf)) {
    if (el.id === 0x18538067) { segment=el; break; }
  }
  if (!segment) return;
  let video, index, scale=1000000;
  for (const el of children(buf,segment)) {
    if (el.id===0x1f43b675) break;
    if (el.end>buf.length) continue;
    if (el.id===0x1549a966) scale=item(buf,el,0x2ad7b1)?.number() ?? scale;
    if (el.id===0x1654ae6b) for (const track of children(buf,el)) {
      if (track.id!==0xae || item(buf,track,0x83)?.number()!==1) continue;
      if (video!=null) return; // ambiguous video selection
      video=item(buf,track,0xd7)?.number();
    }
    if (el.id===0x114d9b74) for (const seek of children(buf,el)) {
      if (seek.id===0x4dbb && item(buf,seek,0x53ab)?.number()===0x1c53bb6b)
        index=segment.start+item(buf,seek,0x53ac)?.number();
    }
  }
  if (!(video>0 && scale>0 && index>=segment.start && index<total && Number.isSafeInteger(index))) return;
  return {base:segment.start,segment,video,index,scale,total};
}

function videoCues(buf, header) {
  const cues=elements(buf).next().value;
  if (!header || cues?.id!==0x1c53bb6b || cues.end>buf.length || header.index+cues.end>header.total) return;
  const points=[];
  for (const point of children(buf,cues)) {
    if (point.end>cues.end) return;
    if (point.id!==0xbb) continue;
    let ticks,offset;
    for (const part of children(buf,point)) {
      if (part.end>point.end) return;
      if (part.id===0xb3) ticks=part.number();
      if (part.id===0xb7 && item(buf,part,0xf7)?.number()===header.video)
        offset=header.base+item(buf,part,0xf1)?.number();
    }
    if (offset==null) continue; // audio/subtitle cue
    const time=ticks*header.scale/1e9;
    if (!Number.isSafeInteger(offset) || offset<header.base || offset>=header.total ||
        !Number.isFinite(time) || time<0 || points.length>=MAX_POINTS) return;
    const prev=points.at(-1);
    if (prev && (time<=prev.time || offset<prev.offset)) return;
    if (!prev || offset!==prev.offset) points.push({time,offset});
  }
  if (points.length<2) return;
  return seconds=>{
    if (!Number.isFinite(seconds)) return;
    let lo=0, hi=points.length;
    while(lo<hi) {
      const mid=(lo+hi)>>>1;
      if(points[mid].time<=seconds) lo=mid+1;
      else hi=mid;
    }
    if (!lo || lo===points.length) return;
    const prev=points[lo-1], next=points[lo];
    if (next.time-prev.time>30) return;
    return {offset:prev.offset, next:next.offset};
  };
}

// Parse only data observed in the media pipe. A verified SeekHead may also
// let the native session start its small tail read alongside the first range.
function createSeekIndex() {
  let head, header, index, headUsed=0, indexUsed=0, length=0, lookup, finished=false;
  function stop() { finished=true; head=index=header=null; }
  function observe(at, chunk, total) {
    if (finished || !total || !chunk.length) return;
    try {
      if (!header) {
        if (at>headUsed) return stop();
        if (!head) head=Buffer.allocUnsafe(Math.min(HEAD_BYTES,total));
        const skip=headUsed-at;
        if (skip>=chunk.length) return;
        headUsed+=chunk.copy(head,headUsed,skip);
        if (headUsed<4) return;
        if (head.readUInt32BE(0)!==0x1a45dfa3) return stop();
        if (headUsed<16384 && headUsed<head.length) return;
        header=readHeader(head.subarray(0,headUsed),total);
        if(!header) { if(headUsed===head.length) stop(); return; }
        at=0;
        chunk=head.subarray(0,headUsed);
        head=null;
      }
      const skip=header.index+indexUsed-at;
      if (skip<0 || skip>=chunk.length) return;
      if (!index) index=Buffer.allocUnsafe(Math.min(INDEX_BYTES,total-header.index));
      indexUsed+=chunk.copy(index,indexUsed,skip);
      if (!length && (indexUsed>=12 || indexUsed===index.length)) {
        const el=elements(index.subarray(0,indexUsed)).next().value;
        if(el?.id!==0x1c53bb6b || el.end>index.length) return stop();
        length=el.end;
      }
      if(length && indexUsed>=length) {
        const table=index.subarray(0,length), meta=header;
        stop();
        // Parsing is not on the pipe's read path. A late index never
        // delays or substitutes a normal seek.
        setImmediate(()=>{try { lookup=videoCues(table,meta); } catch {}});
      }
    } catch {stop();}
  }
  return {observe,find:time=>lookup?.(time),get complete(){return finished;},
    get tail(){return header?.index;}
  };
}
module.exports={readHeader,videoCues,createSeekIndex};
