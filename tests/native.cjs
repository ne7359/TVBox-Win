'use strict';
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const transport=require('../lib/transport');
const gw=require('../main/server');
const mpv=require('../main/mpv');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-native-'));
const media=fs.readFileSync(process.argv[2]);
const offsets=[];
const hls=process.argv[2].endsWith('.m3u8');
const fixture=http.createServer((req,res)=>{
  if(hls) {
    const file=path.join(path.dirname(process.argv[2]),path.basename(req.url));
    if(!fs.existsSync(file))return res.writeHead(404).end();
    return res.writeHead(200,{'content-type':file.endsWith('.ts')?'video/mp2t':'application/vnd.apple.mpegurl'}).end(fs.readFileSync(file));
  }
  const r=/bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start=Number(r?.[1]||0),end=Math.min(Number(r?.[2]||media.length-1),media.length-1);
  offsets.push(start);
  if(start>end)return res.writeHead(416).end();
  res.writeHead(206,{'content-type':'video/mp4','content-length':end-start+1,'content-range':'bytes '+start+'-'+end+'/'+media.length});
  res.end(media.subarray(start,end+1));
});
async function main(){
  if (hls) fixture.listen(0,'127.0.0.1'); // simulated upstream CDN
  else fixture.listen(transport.socketPath(transport.ENGINE));
  await once(fixture,'listening');
  let player;
  try{
    await gw.startServer({dataRoot:dir});
    const messages=[];
    player=await mpv.launch('/api/stream?url='+encodeURIComponent(hls?'http://127.0.0.1:'+fixture.address().port+'/'+path.basename(process.argv[2]):transport.ENGINE+'/spider/mock/proxy/baidu/movie.mp4'),ev=>{
      messages.push(ev);
      if(ev.kind!=='state'||ev.ready)console.log(ev);
    },dir,hls);
    let bytes=0;
    const stream=player.frames().body;
    const reading=(async()=>{try{for await(const chunk of stream)bytes+=chunk.length;}catch{}})();
    async function until(check){
      for(let i=0;i<140;i++){
        if(messages.at(-1)?.kind==='error')throw Error('native error');
        if(check(messages.at(-1)))return;
        await delay(60);
      }
      throw Error(JSON.stringify({last:messages.slice(-2),bytes,offsets}));
    }
    await until(m=>m?.ready || messages.some(x=>x.ready));
    player.control('mute',true);
    player.control('pause',false);
    await until(m=>m?.time>0.2 && bytes>10000);
    player.control('pause',true);
    player.control('seek',2.5);
    await until(m=>m?.time>=2.45);
    assert(messages.some(x=>x.kind==='tracks' && x.tracks.some(t=>t.type==='audio')));
    console.log('PASS libmpv',bytes,'bytes, offsets',offsets.slice(0,8));
  } finally {
    player?.close();fixture.closeAllConnections();fixture.close();gw.stopServer();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
