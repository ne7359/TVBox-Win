const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os'),http=require('node:http');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {profile}=require('../main/profile');
const {listen,fetch,base}=require('./pipe-fixture.cjs');
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-test-'));
  t.after(()=>{
    if(path.dirname(dir)===path.resolve(os.tmpdir()) && /^tvbox-test-[a-zA-Z0-9]{6}$/.test(path.basename(dir)))
      fs.rmSync(dir,{force:true,recursive:true,maxRetries:4});
  });
  return dir;
}
test('固定目录、写入冲突保护、重启恢复和坏文件保护',t=>{
  const root=temp(t), p=profile(root);
  const key='tvboxw_settings', value={autoNext:false};
  assert.equal(p({op:'put',key,value,revision:0}).ok,true);
  assert.equal(p({op:'put',key,value:{},revision:0}).conflict,true);
  assert.deepEqual(profile(root)({op:'get',key}).value,value);
  const file=path.join(root,'userdata',key+'.json');
  fs.writeFileSync(file,'{');
  assert.throws(()=>profile(root)({op:'put',key,value:{},revision:0}));
  assert.equal(fs.readFileSync(file,'utf8'),'{');
});
test('线路重排、同剧换集、动态剧集地址',async()=>{
  const {subtitleKey,resolveEpisode}=await import('../renderer/js/player/playback-state.js');
  const lines=[{name:'new',eps:[{name:'1',id:'a'}]},{name:'old',eps:[{name:'2',id:'b'},{name:'1',id:'c'}]}];
  const old={lineName:'old',epName:'1',epId:'expired',currentTime:23};
  assert.deepEqual(resolveEpisode(lines,old),{li:1,ei:1,seek:23});
  assert.equal(resolveEpisode(lines,{...old,epName:'removed'}),null);
  const work={siteKey:'x',vodId:2};
  assert.notEqual(subtitleKey(work,lines[1],lines[1].eps[0]),subtitleKey(work,lines[1],lines[1].eps[1]));
});
test('动态绑定、连续流、缓存完整性与并发预取',{timeout:15000},async t=>{
  const root=temp(t);
  const size=2*1024*1024;
  const media=Buffer.alloc(size+500,37);
  let accidental=0, fail=false;
  const old=http.createServer((_req,res)=>{accidental++;res.writeHead(404).end();});
  const stub=http.createServer(async(req,res)=>{
    req.resume();
    if(req.url.startsWith('/media')) {
      const [,s,e]=req.headers.range.match(/bytes=(\d+)-(\d*)/);
      const last=Math.min(Number(e||media.length-1),media.length-1);
      if (req.url.includes('slow')) await delay(140);
      if (req.url.includes('broken')) {
        return res.socket.end('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 40-49/100\r\nContent-Length: 10\r\n\r\nabc');
      }
      if (req.url.includes('ignored')) return res.writeHead(200).end('ignored');
      res.writeHead(206,{'Content-Range':'bytes '+s+'-'+last+'/'+media.length,'Content-Length':last-s+1,'Content-Type':'video/mp4'});
      return res.end(media.subarray(+s,last+1));
    }
    if(fail) return res.writeHead(503).end('error');
    const bytes=Number(req.url.split('=')[1]);
    const buf=JSON.stringify({s:'x'.repeat(bytes-8)});
    res.writeHead(200,{'content-type':'application/json'});res.write(buf.slice(0,230));res.end(buf.slice(230));
  });
  old.listen(0,'127.0.0.1');
  await once(old,'listening');
  const preferred=old.address().port,backend=await listen(stub);
  process.env.TVBOX_PRELOAD_AUTOSTART='0';
  process.env.TVBOX_WIN_PORT=String(preferred);
  process.env.TVBOX_WIN_BACKEND_PORT=String(backend);
  const gw=require('../main/server');
  t.after(()=>{gw.stopServer();for(const s of [stub,old]){s.closeAllConnections();s.close();}});
  await gw.startServer({dataRoot:root});
  assert.equal(gw.BACKEND_URL,backend);
  const liveHealth=await fetch(base+'/api/ext/live/health');
  assert.equal(liveHealth.status,200);
  assert.deepEqual(await liveHealth.json(),{health:{}});
  const liveClear=await fetch(base+'/api/ext/live/clear',{method:'POST'});
  assert.equal(liveClear.status,200);
  assert.deepEqual(await liveClear.json(),{health:{}});
  const liveReport=await fetch(base+'/api/ext/live/report');
  assert.equal(liveReport.status,400);
  assert.match((await liveReport.json()).error,/src/);
  const parseList=await fetch(base+'/api/ext/parse/list');
  assert.equal(parseList.status,200);
  const emptyParses=await parseList.json();
  assert.deepEqual(emptyParses.parses,[]);
  assert.match(emptyParses.sampleTarget,/^https:\/\//);
  const parseAdd=await fetch(base+'/api/ext/parse/add',{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'自定义测试',type:1,url:'https://example.invalid/jx?url=',flags:['测试线路']})
  });
  assert.equal(parseAdd.status,200);
  const added=await parseAdd.json();
  assert.equal(added.parses.some(item=>item.origin==='custom'&&item.flags[0]==='测试线路'),true);
  const parseRemove=await fetch(base+'/api/ext/parse/remove',{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({url:'https://example.invalid/jx?url='})
  });
  assert.equal(parseRemove.status,200);
  assert.deepEqual((await parseRemove.json()).parses,[]);
  const parseDirect=await fetch(base+'/api/ext/parse/resolve',{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({url:'https://example.test/direct.mp4'})
  });
  assert.equal(parseDirect.status,200);
  const direct=await parseDirect.json();
  assert.equal(direct.ok,true);
  assert.equal(direct.direct,true);
  for (const route of ['/danmu/auto', '/danmusearch/api/search', '/danmuput', '/js/player/danmu.js']) {
    const retired = await fetch(base + route);
    assert.equal(retired.status, 404, route);
    await retired.text();
  }
  const target=backend+'/media';
  const post=(p,body={})=>fetch(base+p,{method:'POST',body:JSON.stringify(body),signal:AbortSignal.timeout(3500)});
  const api=n=>'/api/spider/mock/detail?n='+n;
  for(const n of [size-1,size,size+1,2200026]){
    const r=await post(api(n));
    assert.equal(r.status,200);
    assert.equal((await r.json()).s.length,n-8);
  }
  const files=()=>fs.readdirSync(path.join(root,'resp_cache'));
  for(let i=0;i<30&&files().filter(f=>f.endsWith('.meta.json')).length<2;i++)await delay(30);
  fail=true;
  assert.equal((await post(api(size))).headers.get('x-cache'),'stale-5xx');
  assert.equal((await post(api(size+1))).status,503);
  const bins=files().filter(f=>f.endsWith('.bin'));
  assert.equal(bins.length,2);
  for(const f of bins) fs.unlinkSync(path.join(root,'resp_cache',f));
  assert.equal((await post(api(size))).status,503);
  const r=await fetch(base+'/api/stream/continuous?url='+encodeURIComponent(target),
      {headers:{Range:'bytes=0-1048575'},signal:AbortSignal.timeout(3000)});
  assert.equal(r.status,206);
  assert.equal(Buffer.from(await r.arrayBuffer()).equals(media.subarray(0,1048576)),true);
  const call=async (action,id,body)=> (await post('/api/stream/prefetch/'+action+'?owner='+id,body)).json();
  const slow=call('start','slow',{url:target+'slow',fromRatio:0.3});
  await delay(40);
  await call('stop','slow');
  assert.equal((await slow).cancelled,true);
  const job=await call('start','a',{url:target,fromRatio:0.2});
  assert.equal(job.total,media.length);
  await call('stop','b');
  assert.equal((await call('status','a')).total,media.length);
  const waitForStop = async owner => {
    for (let i = 0; i < 50; i++) {
      const status = await call('status', owner);
      if (!status.active) return status;
      await delay(20);
    }
    assert.fail('预取未按时结束');
  };
  const done = await waitForStop('a');
  assert.equal(done.error, '');
  assert.equal(done.received, media.length - Math.floor(media.length * 0.2));
  const cached = await fetch(base + '/api/stream?url=' + encodeURIComponent(target), { headers: { range: 'bytes=800000-800019' } });
  assert.equal(cached.headers.get('x-tvbox-cache'), 'hit');
  assert(Buffer.from(await cached.arrayBuffer()).equals(media.subarray(800000, 800020)));
  await call('stop','a');
  for (const name of ['broken', 'ignored']) {
    const job = await call('start', name, { url: target + name, fromByte: 40 });
    assert(job.ok);
    const status = await waitForStop(name);
    assert(status.error);
    assert.equal(status.received, 0);
    assert.equal(require('../main/gateway/stream-cache').directStreamCache.has(target + name), false);
    await call('stop', name);
  }
  assert.equal(accidental,0);
});
