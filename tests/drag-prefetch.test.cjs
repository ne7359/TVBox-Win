'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createDragPrefetch}=require('../main/gateway/drag-prefetch');
const {createSeekIndex,readHeader,videoCues}=require('../main/gateway/seek-index');
const {trusted,applicationPage,applicationFrame,handleApp}=require('../main/protocol');
const {playbackOptions}=require('../main/mpv');
const MiB=1024*1024;

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0,ok=true;
  const requests=[],events=[];
  const controller=createDragPrefetch({
    clock:()=>now,
    find:sec=>sec>=10?{offset:Math.floor(sec)*MiB+17,next:(Math.floor(sec)+12)*MiB}:null,
    eligible:()=>ok,notify:e=>events.push(e),
    open(offset,h){
      const request={offset,usable:true,destroy(){this.usable=false;},end:h.end,promoted:0};
      h.expand=()=>{request.end=h.end;};
      h.promote=()=>{request.promoted++;};
      request.h=h;
      requests.push(request);
      return request;
    }
  });
  return {p:controller,requests,events,tick:n=>{now+=n;t.mock.timers.tick(n)},allowed:value=>{ok=value}};
}

test('悬停、连续扫过、缺索引和不足 90 ms 的拖动不发请求',t=>{
  const {p,requests,tick}=fixture(t);
  p.move(100);tick(1000);
  p.begin();p.move(1);tick(300);
  for(let sec=10;sec<200;sec++){p.move(sec);tick(35);}
  p.commit(199);tick(1000);
  assert.equal(requests.length,0);
});

test('同一关键帧只启动一次，松手后保留在途分段，位置吻合才交给播放器',t=>{
  const {p,requests,events,tick}=fixture(t);
  p.begin();p.move(20);tick(80);p.move(20.6);tick(20);
  assert.equal(requests.length,1);
  assert.equal(requests[0].end+1,22*MiB);
  tick(120);
  assert.equal(requests[0].end+1,30*MiB);
  requests[0].h.received=MiB;
  assert.equal(p.commit(20.7),true);
  p.starved(); // native cache clears as part of a normal seek
  assert.equal(p.take(20*MiB+17),requests[0]);
  assert.equal(p.take(20*MiB+17),undefined);
  assert.equal(requests[0].promoted,1);
  assert.deepEqual(events.map(x=>x.action),['start','expand','commit','hit']);
  assert.equal(events.at(-1).ready,MiB);
  tick(5000);
  assert(requests[0].usable);
});

test('改主意、主动取消、缓冲耗尽、预读失败和偏移不符均释放管道',t=>{
  const {p,requests,tick,allowed}=fixture(t);
  p.begin();p.move(12);tick(100);p.move(30);tick(250);
  assert(!requests[0].usable);
  assert.equal(requests[1].end+1,38*MiB); // first target already cost 2 MiB
  p.cancel();assert(!requests[1].usable);
  allowed(false);p.begin();p.move(44);tick(500);assert.equal(requests.length,2);
  allowed(true);
  for(const act of [()=>p.starved(),()=>requests.at(-1).h.onFailure(),()=>{p.commit(50);assert.equal(p.take(1),undefined);},
                    ()=>p.commit(49),()=>tick(5000),()=>{p.commit(50);tick(2000);}]){
    p.begin();p.move(50);tick(100);act();
    assert(!requests.at(-1).usable);
  }
});

test('连续拖动 60 秒最多预留 30 MiB，到期才释放配额',t=>{
  const {p,requests,tick}=fixture(t);
  for(let i=0;i<10;i++){
    p.begin();p.move(100+i*20);tick(250);p.cancel();
  }
  assert.equal(requests.length,3);
  assert.equal(requests.reduce((s,r)=>s+r.h.reserved,0),30*MiB);
  tick(61000);p.begin();p.move(300);tick(210);assert.equal(requests.length,4);
});

function element(id,...parts){
  const b=Buffer.concat(parts);
  assert(b.length<127);
  return Buffer.concat([Buffer.from(id,'hex'),Buffer.from([128|b.length]),b]);
}
const num=n=>{const b=Buffer.alloc(5);b.writeUIntBE(n,0,5);return b;};
const field=(id,v)=>element(id,num(v));
const seek=element('4dbb',field('53ab',0x1c53bb6b),field('53ac',12345678));
const tracks=element('1654ae6b',element('ae',field('d7',3),field('83',1)));
const info=element('1549a966',field('2ad7b1',2000000));
const prefix=Buffer.concat([element('1a45dfa3'),Buffer.from('1853806701ffffffffffffff','hex'),
  element('114d9b74',seek),tracks,info]);
const point=(time,track,offset)=>element('bb',field('b3',time),element('b7',field('f7',track),field('f1',offset)));
const table=element('1c53bb6b',point(1000,3,5000000000),point(1250,1,85830),point(1500,3,5010000000));
test('MKV 被动索引支持跨包、超过 4 GiB 的位置、非 1 号视频轨和时间缩放',async()=>{
  const total=28000000000;
  const index=createSeekIndex();
  const head=Buffer.concat([prefix,Buffer.alloc(18000)]);
  index.observe(0,head.subarray(0,2),total);
  index.observe(2,head.subarray(2),total);
  const m=readHeader(head,total);
  assert.equal(m.video,3);
  assert.equal(m.index,m.base+12345678);
  index.observe(m.index-3,Buffer.concat([Buffer.alloc(3),table.subarray(0,10)]),total);
  index.observe(m.index+10,table.subarray(10),total);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(index.find(2.6),{offset:m.base+5000000000,next:m.base+5010000000});
  assert(!index.find(1.5));assert(!index.find(3));
  assert(!videoCues(table.subarray(0,table.length-1),m));
  assert(!videoCues(table,{...m,total:10000}));
  assert(!readHeader(Buffer.from('not an MKV'),total));
  assert(!videoCues(element('1c53bb6b',point(1000,3,10),point(900,3,20)),m));
});

test('自定义协议用协议名、主机和主框架验证，不用 null origin',()=>{
  assert.equal(new URL('tvbox://app/player').origin,'null');
  for(const url of ['tvbox://app/','tvbox://app/settings#tab=app','tvbox://app/player.html?p=1'])assert(applicationPage(url));
  for(const url of ['tvbox://app.evil/player','tvbox://a@app/','tvbox://app:1234/player','file:///player','https://app/player','about:blank'])assert(!trusted(url));
  const frame={url:'tvbox://app/player'};
  assert(!applicationPage('tvbox://app/api/stream'));
  assert(!applicationFrame({senderFrame:frame,sender:{mainFrame:{...frame}}}));
  let call;
  handleApp({handle:(_,fn)=>{call=fn;}},'app:test',(_e,value)=>value);
  assert.throws(()=>call({senderFrame:frame}),/非应用窗口/);
  assert.equal(call({senderFrame:frame,sender:{mainFrame:frame}},123),123);
});

test('原生设置有明确白名单，兼容旧缓存档位，完整字幕和关闭预读均不预测',()=>{
  assert.deepEqual(playbackOptions(undefined,'baidu'),{decoder:'auto-copy',cache:160,fast:true,predict:true});
  for(const cache of [128,256,512])assert.equal(playbackOptions({mpvCacheMiB:cache},null).cache,cache);
  assert.equal(playbackOptions({videoDecoder:'software'},'quark').decoder,'no');
  assert.equal(playbackOptions({videoDecoder:'d3d11va'},'uc').decoder,'d3d11va-copy');
  assert.equal(playbackOptions({cacheMode:'low',mpvCacheMiB:9999},'baidu').cache,64);
  assert(!playbackOptions({baiduSeek:'full'},'baidu').predict);
  assert(!playbackOptions({dragPrefetch:false},'baidu').predict);
  assert(!playbackOptions({},'quark').predict);
});
