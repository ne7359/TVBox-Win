'use strict';
const {readVintMarker} = require('../mkv-sub-extractor');

function* elements(buf,from=0,until=buf.length) {
  for(let p=from;p<Math.min(until,buf.length);) {
    const id=readVintMarker(buf,p);
    if(!id.len || id.len>4) return;
    const size=readVintMarker(buf,p+id.len);
    if(!size.len) return;
    const start=p+id.len+size.len;
    const end=start+size.value;
    yield {id:buf.readUIntBE(p,id.len),p,start,end,size:size.len,
      number:()=>end<=buf.length && end<=until && size.value>0 && size.value<=6 ? buf.readUIntBE(start,size.value) : NaN};
    p=end;
  }
}
const children=(b,e)=>elements(b,e.start,e.end);
function item(b,e,id) {
  for(const child of children(b,e)) if(child.id===id) return child;
}
module.exports = {elements, children, item};
