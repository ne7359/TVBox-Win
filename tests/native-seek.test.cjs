'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const http=require('node:http');
const tr=require('../lib/transport');
const {handleContinuousStream,prepareContinuous}=require('../main/gateway/continuous');
const {handleStreamProxy}=require('../main/gateway/proxy');
const {pushStreamCache,clearStreams}=require('../main/gateway/stream-cache');

const MiB=1024*1024;
const size=32*MiB;
const video=Buffer.alloc(size);
for(let pos=0;pos<size;pos+=65536) video.fill(pos/65536,pos,pos+65536);

test('libmpv 原画管道：并行读取、回退、缓存与版本检查',{timeout:180000},async t=>{
  const requests=[];
  // 慢段闸门：reorder 场景的队首段等测试明确放行才返回，不靠固定毫秒数
  // 与慢 runner 抢跑（80ms 窗口内发不满五段曾在 macOS CI 误报 3 !== 5）。
  let releaseSlow;
  const slowGate=new Promise(resolve=>{releaseSlow=resolve;});
  let releaseCancel;
  const cancelGate=new Promise(resolve=>{releaseCancel=resolve;});
  // 队首段闸门：并行场景把队首段扣住，等后续段明确发出（ready 谓词命中）
  // 才放行，断言「后续段先于队首返回」不再赌固定延迟窗口——慢 runner 上
  // 80ms 内并行段发不出来曾多次误报。fallback 只是防死锁的安全阀：逻辑
  // 若退化为串行，超时放行后时序断言照样失败。串行场景（other/compat/
  // explicit）ready 恒假，靠 fallback 放行：若逻辑误变并行，后续段会在
  // 扣住期间发出，断言随即失败。
  const headGates=[
    {match:r=>r.endsWith('/exact'),first:4*MiB,ready:log=>log.some(x=>x.first>=14*MiB),fallback:3000},
    {match:r=>r.endsWith('/jump')||r.endsWith('/limit')||r.endsWith('/changed'),first:4*MiB,ready:log=>log.some(x=>x.first===6*MiB)},
    {match:r=>r.endsWith('/quark/video')||r.endsWith('/uc/video')||r.endsWith('/direct/uc'),first:4*MiB,ready:log=>log.some(x=>x.first===6*MiB)},
    {match:r=>r.endsWith('/alignment'),first:4*MiB+173,ready:log=>log.length>=7},
    {match:r=>r.endsWith('/other/video')||r.endsWith('/compat')||r.endsWith('/explicit'),first:4*MiB,ready:()=>false,fallback:1200},
  ];
  const gateWaiters=new Set();
  const checkGates=route=>{
    const log=requests.filter(x=>x.route===route);
    for(const w of [...gateWaiters]) if(w.route===route && w.ready(log)) w.release();
  };
  const waitGate=(rule,route)=>new Promise(resolve=>{
    const waiter={route,ready:rule.ready,release:()=>{clearTimeout(timer);gateWaiters.delete(waiter);resolve();}};
    const timer=setTimeout(waiter.release,rule.fallback||10000);
    gateWaiters.add(waiter);
    checkGates(route);
  });
  const engine=http.createServer(async(req,res)=>{
    const match=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const first=Number(match[1]), last=Math.min(Number(match[2]),size-1);
    const route=req.url;
    if (route.endsWith('/exact') && req.headers['x-tvbox-baidu-range']==='1')
      res.setHeader('x-tvbox-range-ms',first<5*MiB?'2200':'250');
    const n=requests.filter(x=>x.route===route && x.first===first).length;
    const item={route,first,last,at:performance.now()};
    requests.push(item);
    checkGates(route);
    if (route.endsWith('/limit') && first===6*MiB && !n) return res.writeHead(429).end();
    if ((route.endsWith('/stall') || route.endsWith('/seek-gap')) && first===4*MiB && !n) {
      res.writeHead(206,{'content-range':'bytes '+first+'-'+last+'/'+size,'content-length':last-first+1,etag:'"v1"'});
      res.write(video.subarray(first,first+300000));
      return; // Simulate one stuck origin. The gateway must only re-open the suffix.
    }
    if (route.endsWith('/reorder') && first===4*MiB) await slowGate;
    else if (route.endsWith('/cancel') && first===4*MiB && !n) await cancelGate;
    else {
      const rule=headGates.find(g=>g.first===first && g.match(route));
      if (rule && !n) await waitGate(rule,route);
    }
    if (res.destroyed) return;
    const etag=route.endsWith('/changed') && first===6*MiB ? '"v2"' : '"v1"';
    item.sent=performance.now();
    res.writeHead(206,{'content-range':'bytes '+first+'-'+last+'/'+size,'content-length':last-first+1,etag});
    res.end(video.subarray(first,last+1));
  });
  const gateway=http.createServer((req,res)=>{
    const u=new URL(req.url,tr.GATEWAY);
    const raw=u.searchParams.get('url');
    if(u.pathname==='/api/stream') return handleStreamProxy(req,res,raw,'{}');
    handleContinuousStream(req,res,raw,'{}');
  });
  t.after(()=>{
    releaseSlow();releaseCancel();
    for(const w of [...gateWaiters]) w.release();
    clearStreams();
    for(const s of [gateway,engine]) {s.closeAllConnections();s.close();}
  });
  for(const [s,origin] of [[engine,tr.ENGINE],[gateway,tr.GATEWAY]]) {
    s.listen(tr.socketPath(origin));
    await once(s,'listening');
    assert.equal(typeof s.address(),'string');
  }
  async function read(route,range,native=true,continuous=true,metadata={}) {
    const url=tr.GATEWAY+'/api/stream'+(continuous?'/continuous':'')+'?playback=qa.1&url='+encodeURIComponent(tr.ENGINE+route);
    const headers={range:'bytes='+range,...metadata};
    if(native)headers['x-tvbox-native']='1';
    const req=tr.get(url,{headers,signal:AbortSignal.timeout(20000)});
    const [res]=await once(req,'response');
    const body=[];
    for await(const chunk of res)body.push(chunk);
    return {status:res.statusCode,data:Buffer.concat(body),range:res.headers['content-range']};
  }
  const baidu='/spider/mock/4/proxy/baidu/';
  await t.test('百度流式读取从短段扩展，按序交付且队首阻塞期间最多预取 12 MiB',async()=>{
    const route=baidu+'exact';
    const result=await read(route,'0-');
    assert(result.data.equals(video));
    const all=requests.filter(x=>x.route===route).sort((a,b)=>a.first-b.first);
    assert.equal(all[0].last,MiB/2-1);
    for(let i=1;i<all.length;i++)assert.equal(all[i].first,all[i-1].last+1);
    const slow=all.find(x=>x.first===4*MiB);
    assert(slow);
    assert(all.filter(x=>x.at<slow.sent).every(x=>x.last<16*MiB));
    assert(pushStreamCache.get(route).directRange);
  });
  const seed=route=>read(route,'0-100',false,false);
  const calls=route=>requests.filter(r=>r.route===route);
  // 等明确状态而非固定毫秒：有界等待，超时带已发出段起点诊断。
  const waitFor=async(predicate,label,route)=>{
    const deadline=Date.now()+15000;
    while(!predicate()) {
      if(Date.now()>deadline) throw new Error(label+'超时'+(route?'，已发出段起点：'+calls(route).map(x=>x.first/MiB).join(','):''));
      await delay(5);
    }
  };
  const waitStable=route=>{
    let stable=0, seen=calls(route).length;
    return waitFor(()=>{
      const now=calls(route).length;
      stable=now===seen ? stable+1 : 0;
      seen=now;
      return stable>=20;
    },'请求数稳定',route);
  };
  function holdAt(route,offset,stop) {
    const hold={end:stop-1,received:0,reserved:stop-offset};
    const url=tr.GATEWAY+'/api/stream/continuous?playback=qa.3&url='+encodeURIComponent(tr.ENGINE+route);
    const stream=prepareContinuous(url,{range:'bytes='+offset+'-','x-tvbox-native':'1'},hold,()=>{});
    return {hold,stream};
  }
  await t.test('拖动只读预算内的区间，松手时直接接管已完成和在途的分段',async()=>{
    const route=baidu+'preview';
    await seed(route);
    const start=4*MiB;
    const {hold,stream}=holdAt(route,start,6*MiB);
    await waitFor(()=>hold.received>=2*MiB,'拖动预读完成',route);
    assert.equal(hold.received,2*MiB);
    assert.equal(stream.readableLength,0);
    assert.equal(calls(route).length,2);
    hold.end=14*MiB-1;
    hold.expand();
    await waitFor(()=>calls(route).some(x=>x.first>=6*MiB),'扩窗补读发出',route);
    await waitStable(route);
    assert(calls(route).every(x=>x.last<14*MiB));
    hold.promote();
    const parts=[];
    for await(const chunk of stream)parts.push(chunk);
    assert(Buffer.concat(parts).equals(video.subarray(start)));
    const log=calls(route).slice(1).sort((a,b)=>a.first-b.first);
    assert.equal(log[0].first,start);
    for(let i=1;i<log.length;i++)assert.equal(log[i].first,log[i-1].last+1);
    assert.equal(log.at(-1).last,size-1);
  });
  await t.test('取消不继续填充，限流时停止预测且不做额外重试',async()=>{
    const route=baidu+'cancel';
    await seed(route);
    const {stream}=holdAt(route,4*MiB,6*MiB);
    // 队首段被 cancelGate 扣住不返回：等它明确发出再取消，取消后等
    // 请求数稳定再断言没有继续填充——旧版固定等 15ms 就取消，慢
    // runner 上段还没发出，断言误报 1 !== 2。
    try {
      await waitFor(()=>calls(route).length>=2,'取消段发出',route);
      const closed=once(stream,'close');
      stream.destroy();
      await closed;
      await waitStable(route);
      assert.equal(calls(route).length,2);
    } finally {
      releaseCancel();
    }
    const limit=baidu+'preview/limit';
    await seed(limit);
    const rejected=holdAt(limit,6*MiB,8*MiB);
    await once(rejected.stream,'close');
    assert(rejected.hold.failed);
    assert(pushStreamCache.get(limit).cooldownUntil>Date.now());
    assert(holdAt(limit,6*MiB,8*MiB).hold.failed);
    assert.equal(calls(limit).length,2);
  });
  await t.test('已知总长，目标与下一段并行，乱序返回仍逐字节相同',async()=>{
    const route=baidu+'jump';
    await seed(route);
    const r=await read(route,4*MiB+'-');
    const [,a,b]=calls(route);
    assert.equal(a.first,4*MiB);
    assert.equal(b.first,6*MiB);
    assert(b.at<a.sent && b.sent<a.sent);
    assert.equal(r.status,206);
    assert.equal(r.range,'bytes '+4*MiB+'-'+(size-1)+'/'+size);
    assert(r.data.equals(video.subarray(4*MiB)));
  });
  await t.test('缓存仅覆盖一段前缀，补齐后续数据且不重复下载已缓存前缀',async()=>{
    const route=baidu+'prefix';
    await read(route,4*MiB+'-'+(5*MiB-1),false,false);
    const r=await read(route,4*MiB+'-');
    assert(r.data.equals(video.subarray(4*MiB)));
    const later=calls(route).slice(1);
    assert(later.every(x=>x.first>=5*MiB));
    assert(later.some(x=>x.first===5*MiB && x.last===6*MiB-1));
  });
  await t.test('相邻段限流时先交付队首，单路补齐并记录冷却',async()=>{
    const route=baidu+'limit';
    await seed(route);
    const r=await read(route,4*MiB+'-');
    const log=calls(route);
    const retries=log.filter(x=>x.first===6*MiB);
    assert.equal(retries.length,2);
    assert(retries[1].at>=log[1].sent);
    assert(pushStreamCache.get(route).cooldownUntil>Date.now());
    assert(r.data.equals(video.subarray(4*MiB)));
  });
  await t.test('正文停摆时在缓冲耗尽前仅重新读取缺失后缀',async()=>{
    const route=baidu+'stall';
    await seed(route);
    pushStreamCache.get(route).cooldownUntil=Date.now()+60000;
    const r=await read(route,4*MiB+'-');
    const log=calls(route), recovery=log.filter(x=>x.first===4*MiB+300000);
    assert.equal(recovery.length,1);
    assert.equal(recovery[0].last,4*MiB+MiB/2-1);
    assert(recovery[0].at-log[1].at>=7900 && recovery[0].at-log[1].at<14000);
    assert(r.data.equals(video.subarray(4*MiB)));
    console.log('Suffix recovery after',Math.round(recovery[0].at-log[1].at),'ms');
  });
  await t.test('百度定位后队首停滞且后段已到，提前补缺失后缀并且只补一次',async()=>{
    const route=baidu+'seek-gap';
    await seed(route);
    const r=await read(route,4*MiB+'-');
    const log=calls(route), recovery=log.filter(x=>x.first===4*MiB+300000);
    assert.equal(recovery.length,1);
    assert.equal(recovery[0].last,6*MiB-1);
    assert(recovery[0].at>=log[1].at+1950 && recovery[0].at<log[1].at+8000);
    assert(r.data.equals(video.subarray(4*MiB)));
    console.log('Seek gap repaired after',Math.round(recovery[0].at-log[1].at),'ms');
  });
  await t.test('异步到达的新版本不能与旧文件拼接',async()=>{
    const route=baidu+'changed';
    await seed(route);
    const r=await read(route,4*MiB+'-');
    assert.equal(r.status,502);
  });
  await t.test('夸克和 UC 已知总长后的定位并行读取三个短段',async()=>{
    for(const route of ['/spider/mock/proxy/quark/video','/spider/mock/3/proxy/uc/video']) {
      await seed(route);
      const res=await read(route,4*MiB+'-');
      assert(res.data.equals(video.subarray(4*MiB)));
      const [a,b,c]=calls(route).slice(1);
      assert.equal(a.last-a.first+1,MiB);
      assert.equal(b.first,5*MiB);
      assert.equal(c.first,6*MiB);
      assert(b.at<a.sent && c.at<a.sent);
    }
  });
  await t.test('定位时后段先到可以继续补读，慢段没有返回前最多排五段', async()=>{
    const route='/spider/push/proxy/quark/reorder';
    await seed(route);
    // 队首段被闸门扣住不返回：等明确状态——五段全部发出、后四段全部
    // 返回——再断言排队数，而不是赌慢段在固定毫秒内不返回。等待有界，
    // 超时带已发出段起点诊断；无论成败都放行闸门，避免拖住后续子测试。
    const reading=read(route,4*MiB+'-');
    reading.catch(()=>{});
    try {
      await waitFor(()=>calls(route).length>=6,'五段发出',route); // seed + 五段
      await waitFor(()=>calls(route).slice(2,6).every(x=>x.sent),'后四段返回',route);
      // 后段已全部返回、队首仍被扣住：若上限失效，补发会在此时发生。
      // 等请求数稳定再断言，不超五段。
      await waitStable(route);
      assert.equal(calls(route).length,6,'慢段未返回前最多排五段');
    } finally {
      releaseSlow();
    }
    const res=await reading;
    const log=calls(route).slice(1);
    const early=log.filter(item=>item.at<log[0].sent);
    assert.equal(early.length,5);
    assert.deepEqual(early.map(x=>x.first).sort((a,b)=>a-b),[4,5,6,7,8].map(x=>x*MiB));
    assert(res.data.equals(video.subarray(4*MiB)));
  });
  await t.test('UC 直链只在已确认长度的原生会话中提前读取',async()=>{
    const route='/fixture/direct/uc';
    const res=await read(route,4*MiB+'-',true,true,{'x-tvbox-drive':'uc','x-tvbox-length':String(size)});
    const [first,second,third]=calls(route);
    assert.equal(first.last-first.first+1,MiB);
    assert(second.at<first.sent && third.at<first.sent);
    assert(res.data.equals(video.subarray(4*MiB)));
    const other='/fixture/direct/random';
    await read(other,4*MiB+'-',true,true,{'x-tvbox-drive':'unknown','x-tvbox-length':String(size)});
    assert.equal(calls(other)[0].last-calls(other)[0].first+1,MiB/2);
  });
  await t.test('百度非整块跳转不读起点之前的字节，相邻区间落在不同的引擎块上',async()=>{
    const route=baidu+'alignment';
    await seed(route);
    const offset=4*MiB+173;
    const r=await read(route,offset+'-');
    const log=calls(route).slice(1).sort((a,b)=>a.first-b.first);
    assert.equal(log[0].first,offset);
    assert.equal(log[0].last,6*MiB-1);
    assert(log.slice(1,6).every(part=>part.at<log[0].sent));
    assert(log.filter(part=>part.at<log[0].sent).length<=8);
    for(let i=1;i<log.length;i++){
      assert.equal(log[i].first,log[i-1].last+1);
      assert.equal(log[i].first%MiB,0);
      assert.equal(log[i].last,Math.min(size-1,log[i].first+(log[i].first-offset<16*MiB?2:4)*MiB-1));
    }
    assert(r.data.equals(video.subarray(offset)));
  });
  await t.test('百度尾部索引精确读取至文件末尾，没有多余的后续请求',async()=>{
    const route=baidu+'tail';
    await seed(route);
    const start=size-522037;
    const r=await read(route,start+'-');
    const log=calls(route).slice(1);
    assert.equal(log.length,1);
    assert.equal(log[0].first,start);
    assert.equal(log[0].last,size-1);
    assert(r.data.equals(video.subarray(start)));
  });
  await t.test('其他网盘、非原生和闭区间保持原有粒度，片尾不超读',async()=>{
    for (const [route,range,native] of [
      ['/spider/mock/proxy/other/video',4*MiB+'-',true],
      [baidu+'compat',4*MiB+'-',false],
      [baidu+'explicit',4*MiB+'-'+(5*MiB-1),true],
    ]) {
      await seed(route);
      const res=await read(route,range,native);
      const [,a,b]=calls(route);
      assert.equal(a.last-a.first+1,MiB/2);
      assert(b.at>=a.sent);
      assert(res.data.equals(video.subarray(a.first,range.endsWith('-')?size:5*MiB)));
      assert(calls(route).every(x=>x.last<size));
    }
  });
});
