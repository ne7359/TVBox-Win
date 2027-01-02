const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const policy = import('../renderer/js/player/preload-policy.js');

const high = { inputBps: 16000000, mediaBps: 4000000 };
const slow = { inputBps: 3500000, mediaBps: 4000000 };
function player(t, ahead, rate=1) {
  const currentTime = 100 + t * rate;
  return { currentTime, duration:200, playbackRate:rate, readyState:4,
    buffered:{length:1,start:()=>99,end:()=>currentTime+ahead} };
}
async function fixture(duration=200) {
  const { createPreloadPolicy } = await policy;
  let t=0;
  const plan = createPreloadPolicy(()=>t*1000);
  return (at,ahead,stats=high,rate=1) => {
    t=at;
    return plan.assess({...player(t,ahead,rate),duration},0,()=>stats);
  };
}

test('长片不限剩余时长，高速和充足缓冲须持续同时满足，早期限速取富余带宽的八分之一',async()=>{
  const fast=await fixture(3600), modest=await fixture(3600), short=await fixture(3600), twice=await fixture(3600);
  for (let i=0;i<=7;i++) {
    const plan=fast(i,35);
    if (i<6) assert(!plan.ready);
    else {
      assert(plan.early && plan.ready);
      assert.equal(plan.bytesPerSecond,187500);
      assert.equal(plan.capBytes,4194304);
    }
    assert(!modest(i,60,{...high,inputBps:8000000}).ready);
    assert(!short(i,19).ready);
    assert(!twice(i,40,high,2).ready);
  }
  assert(fast(8,20).stop);
});

test('长片已完整缓冲或内核主动停读时也先稳定观看，再限速预读',async()=>{
  const full=await fixture(900), idle=await fixture(900), stuck=await fixture(900);
  for (let i=0;i<=7;i++) {
    const a=full(i,800-i,{}), b=idle(i,60-i,{idle:true});
    assert(!stuck(i,60-i,{idle:false}).ready);
    if (i<6) { assert(!a.ready && !b.ready); continue; }
    assert(a.ready && a.complete && b.ready && b.idle);
    assert.equal(a.bytesPerSecond,524288);
    assert.equal(b.bytesPerSecond,524288);
  }
});

test('高峰、断续补充和回拖不能触发长片预读，进入最后两分钟仍有常规机会',async()=>{
  const spike=await fixture(3600), progress=await fixture(3600), normal=await fixture(226);
  for (let i=0;i<=6;i++) {
    assert(!spike(i,55,i===6 ? { ...high, inputBps:500000000 } : slow).ready);
    assert(!progress(i,50-i+(i>4?25:0),{}).ready);
    const plan=normal(i,30,{...high,inputBps:8500000});
    assert.equal(!!plan.ready,i===6);
  }
  assert(progress(2,55).stop);
});

test('从下载切换到主动停读，只计一次完整的空闲观察期',async()=>{
  const plan = await fixture();
  plan(0,60);
  for(let i=1;i<=5;i++) assert(!plan(i,60-i,{idle:true}).ready);
  assert(plan(6,54,{idle:true}).idle);
  assert(!plan(7,53,{idle:false}).ready);
});

test('中等缓冲但持续富余可提前开始，短时高峰和只够播放的网速不触发', async()=>{
  const ample=await fixture(), spike=await fixture(), barely=await fixture(), low=await fixture();
  for (let i=0;i<=7;i++) {
    const plan=ample(i,16);
    if (i<5) assert(!plan.ready);
    else {
      assert(plan.ready && !plan.complete);
      assert.equal(plan.bytesPerSecond,375000);
      assert.equal(plan.capBytes,2097152);
    }
    assert(!spike(i,28,i===5 ? { ...high, inputBps:250000000 } : slow).ready);
    assert(!barely(i,50,{ ...high, inputBps:4500000 }).ready);
    assert(!low(i,7).ready);
  }
});

test('按倍速折算实际余量与用量，读取闲置不当作断网，未知码率仅允许持续增长', async()=>{
  const x2=await fixture(), burst=await fixture(), unknown=await fixture(), empty=await fixture();
  for (let i=0;i<=6;i++) {
    assert(!x2(i,30,high,2).ready);
    const a=burst(i,30,i%2 ? { ...high, inputBps:0,idle:true } : high);
    const b=unknown(i,20+i,{});
    assert(!empty(i,30,{}).ready);
    if (i===6) {
      assert.equal(a.bytesPerSecond,375000);
      assert.equal(b.bytesPerSecond,96*1024);
    }
  }
});

test('达到缓存上限后的主动停读可以限速预读，非空闲的同样缓冲量不可掩盖断网', async()=>{
  const idle=await fixture(), stalled=await fixture();
  for (let i=0;i<=6;i++) {
    const plan = idle(i,65-i,{idle:true});
    if (i>=5) assert(plan.idle && plan.bytesPerSecond===768*1024);
    assert(!stalled(i,65-i,{inputBps:0,mediaBps:4000000}).ready);
  }
  assert(!idle(7,58,{idle:false}).ready);
});

test('未知网速时单个长分片不能作为持续富余的依据',async()=>{
  const plan = await fixture();
  for (let i=0;i<=6;i++) assert(!plan(i,25-i+(i>=5?15:0),{}).ready);
});

test('开始预读后缓冲下降、网速骤降或跳转及时让路，完整缓存无需测速', async()=>{
  const drop=await fixture(), speed=await fixture(), seek=await fixture();
  for (let i=0;i<=5;i++) {
    drop(i,32);
    speed(i,32);
    seek(i,32);
  }
  for (let i=6;i<=8;i++) {
    const a=drop(i,32-(i-5));
    speed(i,32,slow);
    if (i===8) assert(a.stop);
  }
  assert(speed(9,32,slow).stop);
  assert(seek(15,20).stop);
  assert.equal(drop(10,90,slow).capBytes,8*1048576);
});

test('隐藏窗口稀疏进度事件与静止缓冲边缘仍能触发预读（Windows CI 回归）',async()=>{
  const { createPreloadPolicy } = await policy;
  const vid = (pos, edge) => ({ currentTime: pos, duration: 180, playbackRate: 1,
    readyState: 4, paused: false, seeking: false, ended: false,
    buffered: { length: 1, start: () => 0, end: () => edge } });
  // timeupdate 每 3 秒一次：位置推进与间隔相符，观察期不能被清零。
  let t = 0;
  const sparse = createPreloadPolicy(() => t);
  let plan;
  for (let i = 0; i <= 4; i++) {
    t = i * 3000;
    plan = sparse.assess(vid(50 + i * 3, 120), 24, () => ({ idle: true }));
    if (i < 2) assert(!plan.ready);
  }
  assert(plan.ready && plan.idle);
  // 推进对不上间隔（暂停后恢复）仍重置，不误判稳定。
  t = 0;
  const resumed = createPreloadPolicy(() => t);
  resumed.assess(vid(50, 120), 24, () => ({ idle: true }));
  t = 6000;
  assert(resumed.assess(vid(51, 120), 24, () => ({ idle: true })).stop);
  // 直连无码率测量、缓冲边缘静止且余量充足：视为已达缓存上限停读。
  t = 0;
  const capped = createPreloadPolicy(() => t);
  for (let i = 0; i <= 12; i++) {
    t = i * 500;
    plan = capped.assess(vid(50 + i * 0.5, 120), 24, () => ({ idle: false }));
    if (i < 10) assert(!plan.ready);
  }
  assert(plan.ready && plan.idle && plan.bytesPerSecond === 768 * 1024);
  // 已知码率却零输入是断网迹象，静止边缘不放行。
  t = 0;
  const stalled = createPreloadPolicy(() => t);
  for (let i = 0; i <= 12; i++) {
    t = i * 500;
    assert(!stalled.assess(vid(50 + i * 0.5, 120), 24,
      () => ({ idle: false, inputBps: 0, mediaBps: 4000000 })).ready);
  }
});

test('低速打断后保留地址，稳定恢复只补试一次，旧请求返回不覆盖结果', async()=>{
  const { createEpisodeResolver } = await import('../renderer/js/player/episode-resolver.js');
  const attempts = [];
  let now=0;
  const links = createEpisodeResolver('/api/spider/a/play',{
    clock:()=>now,monotonic:()=>now,measure:()=>high,
    request(url,body,timeout,signal) {
      const req = Promise.withResolvers();
      attempts.push({url,signal,...req});
      if (attempts.length === 1) req.resolve({url:'https://example.test/next.m3u8'});
      return req.promise;
    }
  });
  const line={name:'高清',eps:[{id:1},{id:2}]};
  const sample=async (i,ahead)=>{
    now=i*1000;
    links.prepareNext(line,0,player(i,ahead),0);
    await tick();
  };
  for(let i=0;i<=6;i++) await sample(i,30);
  assert.equal(attempts.length,2);
  await sample(7,8);
  assert(attempts[1].signal.aborted);
  for(let i=8;i<=18;i++) await sample(i,30);
  assert.equal(attempts.length,2);
  await sample(19,30);
  assert.equal(attempts.length,3);
  assert.equal(attempts[2].url,'/api/stream/prefetch/next');
  attempts[1].resolve({bytes:50,warm:'cancelled'});
  await tick();
  assert.equal(links.nextBytes,0);
  links.stopBuffering();
  assert(attempts[2].signal.aborted);
  attempts[2].reject(Error('aborted'));
  for(let i=20;i<=40;i++) await sample(i,30);
  assert.equal(attempts.length,3);
  const link=await links.resolve(line,line.eps[1],{signal:new AbortController().signal});
  assert(link.fromCache && !link.warm);
});
test('当前集已完整缓冲且在最后两分钟内时首次评估即放行（冒烟确定区）', async () => {
  const { createPreloadPolicy } = await policy;
  const plan = createPreloadPolicy(() => 0);
  // 与冒烟场景同形：时长 180、跳尾 24、位置 140、缓冲到末尾、0.25 倍速，
  // 无网速测量也立即 ready，不依赖观察期/timeupdate 密度。
  const vid = { currentTime: 140, duration: 180, playbackRate: 0.25, readyState: 4,
    paused: false, seeking: false, ended: false,
    buffered: { length: 1, start: () => 140, end: () => 180 } };
  const result = plan.assess(vid, 24, () => ({}));
  assert(result.ready && result.complete && result.capBytes === 8 * 1048576);
});
