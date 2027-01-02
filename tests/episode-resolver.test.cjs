const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const resolver = import('../renderer/js/player/episode-resolver.js');

const playUrl = '/api/ext/spider/test/play?src=demo';
const line = { name: '原画', eps: [{ id: 'one' }, { id: 'two' }, { id: 'three' }] };
const video = {
  duration: 1800, currentTime: 1700, playbackRate: 1, readyState: 4,
  buffered: { length: 1, start: () => 1680, end: () => 1800 }
};
const media = { url: 'https://example.test/2.mp4', header: { Referer: 'demo' }, subs: [{ name: '中文' }] };

async function fixture(reply = () => media, options, measure) {
  const { createEpisodeResolver } = await resolver;
  const calls = [];
  let now = 1800000000000;
  const links = createEpisodeResolver(playUrl, {
    options, measure, monotonic: () => now,
    clock: () => now,
    request(url, body, timeout, signal, priority) {
      calls.push({ url, body, timeout, signal, priority });
      return reply(calls.length);
    }
  });
  return {
    calls, links, advance(ms) { now += ms; },
    prepare: (changes = {}, outro = 0) => links.prepareNext(line, 0, { ...video, ...changes }, outro),
    select: (options = {}) => links.resolve(line, line.eps[1], { signal: new AbortController().signal, ...options })
  };
}

test('下一集按倍速和实际跳尾点提前两分钟解析，等待画面和连续缓冲就绪', async () => {
  const { prepare, calls } = await fixture();
  prepare({ duration: Infinity });
  prepare({ duration: 60, currentTime: 2, buffered: { length: 1, start: () => 0, end: () => 60 } });
  prepare({ duration: 1700 });
  prepare({ ended: true });
  prepare({ readyState: 2 });
  prepare({ buffered: { length: 1, start: () => 1699, end: () => 1701 } });
  prepare({ playbackRate: 0.5 });
  const fast = { duration: 2000, playbackRate: 2, buffered: {length:1,start:()=>1680,end:()=>1940} };
  prepare(fast, 59);
  assert.equal(calls.length, 0);
  prepare(fast, 60);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { flag: '原画', id: 'two' });
  assert.equal(calls[0].priority, 'low');
  assert.equal(calls[0].url, playUrl);
});

test('末集、直播、重复或空标识、会永久转存的阿里分享不发起预解析', async () => {
  const { links, calls } = await fixture();
  links.prepareNext(line, 2, video, 0);
  links.prepareNext({ ...line, name: '直播' }, 0, video, 0);
  const ali = Buffer.from(JSON.stringify({ providerId: 'ali', shareId: 'test' })).toString('base64');
  for (const id of ['', 'one', ali]) {
    links.prepareNext({ ...line, eps: [line.eps[0], { id }] }, 0, video, 0);
  }
  assert.equal(calls.length, 0);
});

test('重复进度事件和提前点击下一集共享一次解析，保留请求头、字幕和原始有效期', async () => {
  const pending = Promise.withResolvers();
  const { prepare, calls, select, advance } = await fixture(() => pending.promise);
  prepare();
  prepare();
  const switching = select();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  pending.resolve(media);
  const hit = await switching;
  assert.equal(hit.prepared, true);
  assert.deepEqual(hit.data, media);
  advance(60000);
  prepare();
  const replay = await select();
  assert.equal(replay.fromCache, true);
  assert.equal(replay.deadline, hit.deadline);
  assert.equal(replay.at, hit.at);
  assert.equal(calls.length, 1);
});

test('预解析失败、验证、错误地址或旧响应静默放弃，不循环重试，切集走正常解析', async () => {
  for (const result of [null, { error: '登录' }, { url: 'file:///x' }, { url: 'https://' }, { ...media, _gatewayStale: true },
    { ...media, code: 'YUEYUE_VERIFICATION_REQUIRED' }]) {
    const { prepare, calls, select } = await fixture(n => {
      if (n > 1) return media;
      if (!result) throw Error('timeout');
      return result;
    });
    prepare();
    await tick();
    prepare();
    assert.equal(calls.length, 1);
    const link = await select();
    assert.equal(link.data, media);
    assert(!link.fromCache);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].priority, 'auto');
    assert.equal(calls[1].url, playUrl + '&refresh=1');
  }
});

test('预解析的签名到期、挂流失败和强制刷新都绕过旧缓存', async () => {
  const { links, prepare, calls, select, advance } = await fixture(n =>
    n === 1 ? { url: media.url + '?expires=1800000120' } : media);
  prepare();
  await tick();
  advance(60001);
  const fresh = await select();
  assert.equal(fresh.data, media);
  assert(!fresh.fromCache);
  links.invalidate(fresh.key);
  assert(!(await select()).fromCache);
  assert(!(await select({ refresh: true })).fromCache);
  assert.deepEqual(calls.slice(1).map(c => c.url), Array(3).fill(playUrl + '&refresh=1'));
});

test('跨线同 ID、跳集、刷新和关闭都会取消预解析，迟到的响应不能写入缓存', async () => {
  for (const action of ['line', 'jump', 'refresh', 'close']) {
    const pending = Promise.withResolvers();
    const { links, prepare, calls, select } = await fixture(n => n === 1 ? pending.promise : media);
    prepare();
    const options = { signal: new AbortController().signal };
    if (action === 'line') await links.resolve({ ...line, name: '极速' }, line.eps[1], options);
    if (action === 'jump') await links.resolve(line, line.eps[2], options);
    if (action === 'refresh') await select({ refresh: true });
    if (action === 'close') links.cancelNext();
    assert(calls[0].signal.aborted);
    pending.resolve({ url: 'https://example.test/wrong' });
    await tick();
    assert.equal((await select()).data, media);
  }
});

test('接管请求后再次切集会中止该请求，不额外发起前台解析', async () => {
  const pending = Promise.withResolvers();
  const { prepare, calls, select } = await fixture(() => pending.promise);
  prepare();
  const controller = new AbortController();
  const opening = select({ signal: controller.signal });
  controller.abort();
  assert(calls[0].signal.aborted);
  pending.resolve(media);
  await assert.rejects(opening, { name: 'AbortError' });
  assert.equal(calls.length, 1);
});

const pan = { url: 'http://tvbox-engine.invalid/spider/push/proxy/quark/next' };
const enough = { buffered: { length: 1, start: () => 1690, end: () => 1800 } };
function partial(elapsed, ahead, rate=1) {
  const currentTime = video.currentTime + elapsed * rate;
  return { currentTime, playbackRate: rate, buffered: { length: 1, start: () => 1690, end: () => currentTime + ahead } };
}

async function watchEarly(ctx) {
  for (let i=0;i<=7;i++) {
    if (i) ctx.advance(1000);
    ctx.prepare({...partial(i,45),duration:5400});
    await tick();
  }
  assert.equal(ctx.calls.length,2);
  assert.equal(ctx.calls[1].body.early,true);
}

test('手动切集复用早期预读，失效前不反复下载，不影响加载前台视频',async()=>{
  const ctx=await fixture(n=>n===1 ? media : {bytes:400,warm:'early',ttl:1800000},
    undefined,()=>({inputBps:25000000,mediaBps:5000000}));
  await watchEarly(ctx);
  ctx.advance(10*60000);
  ctx.prepare({...partial(607,48),duration:5400});
  const hit=await ctx.select();
  assert.equal(hit.warm,'early');
  assert.equal(hit.preparedBytes,400);
  assert.equal(ctx.calls.length,2);
});

// 按秒推进一集 45 分钟的播放时钟。仅在临近续期的时间段密集派发进度事件。
async function longEpisode(reply, duration = 2700) {
  const high = { inputBps: 25000000, mediaBps: 5000000 };
  let stats = high, previous = 0;
  const ctx = await fixture(reply, undefined, () => stats);
  async function play(t, ahead = 45, metrics = high) {
    stats = metrics;
    ctx.advance((t - previous) * 1000);
    previous = t;
    const currentTime = 10 + t;
    ctx.prepare({ duration, currentTime, buffered:{length:1,start:()=>0,end:()=>currentTime+ahead} });
    await tick();
  }
  for (let t = 0; t <= 7; t++) await play(t);
  return { ...ctx, play };
}
const oldWarm = {bytes:400,warm:'old',ttl:1800000};
const newWarm = {bytes:600,warm:'new',ttl:1800000};
const updated = {url:'https://example.test/new.mp4'};

test('45 分钟长片在缓存过期前刷新，超过旧期限手动切集仍可命中新地址与缓存', async()=>{
  const ctx = await longEpisode(n=>[media, oldWarm, updated, newWarm][n-1]);
  await ctx.play(27*60+59);
  assert.equal(ctx.calls.length,2);
  for(let t=1680;t<1710;t++) await ctx.play(t);
  assert.equal(ctx.calls.length,4);
  assert.equal(ctx.calls[2].url,playUrl+'&refresh=1');
  assert.equal(ctx.calls[3].body.url,updated.url);
  assert.equal(ctx.calls[3].body.previous,'old');
  assert(ctx.calls[3].body.bytesPerSecond<=524288);
  assert(ctx.calls.every(c=>c.priority==='low'));
  await ctx.play(31*60);
  const hit=await ctx.select();
  assert.equal(hit.data,updated);
  assert.equal(hit.warm,'new');
  assert.equal(hit.preparedBytes,600);
  assert.equal(ctx.calls.length,4);
});

test('刷新取链或下载尚未完成时立即复用旧缓存，迟到的结果不得污染下一轮', async()=>{
  for (const stage of [3,4]) {
    const pending=Promise.withResolvers();
    const ctx=await longEpisode(n=>n===stage ? pending.promise : [media,oldWarm,updated][n-1]);
    for(let t=1680;t<1700;t++) await ctx.play(t);
    assert.equal(ctx.calls.length,stage);
    assert.equal(ctx.links.status,'正在刷新');
    assert.equal(ctx.links.nextBytes,400);
    const hit=await ctx.select();
    assert.equal(hit.data,media);
    assert.equal(hit.warm,'old');
    assert(ctx.calls[stage-1].signal.aborted);
    pending.resolve(stage===3 ? updated : newWarm);
    await tick();
    assert.equal(ctx.links.nextBytes,0);
    assert.equal((await ctx.select()).data,media);
  }
});

test('当前集带宽不足推迟刷新，恢复后才开始，缓冲跌落立即撤销并保留旧缓存', async()=>{
  const pending=Promise.withResolvers();
  const ctx=await longEpisode(n=>[media,oldWarm,updated,pending.promise][n-1]);
  for(let t=1680;t<1710;t++) await ctx.play(t,45,{inputBps:3500000,mediaBps:5000000});
  assert.equal(ctx.calls.length,2);
  for(let t=1710;t<1730;t++) await ctx.play(t);
  assert.equal(ctx.calls.length,4);
  await ctx.play(1730,5);
  assert(ctx.calls[3].signal.aborted);
  pending.resolve(newWarm);
  await tick();
  assert.equal((await ctx.select()).warm,'old');
});

test('刷新失败限次退避，原缓存能覆盖片尾时跳过刷新',async()=>{
  const failed=await longEpisode(n=>n===1? media : n===2 ? oldWarm : {error:'offline'});
  for(let t=1680;t<1790;t++) await failed.play(t);
  assert.equal(failed.calls.length,4);
  assert.equal((await failed.select()).warm,'old');
  const covered=await longEpisode(n=>n===1 ? media : oldWarm,1750);
  for(let t=1680;t<1710;t++) await covered.play(t);
  assert.equal(covered.calls.length,2);
});

test('分片缓存即将过期但地址有效时只刷新媒体，不重复请求网盘转存',async()=>{
  const ctx=await longEpisode(n=>n===1 ? pan : {warm:'cache'+n,bytes:500,ttl:180000});
  for(let t=135;t<172;t++) await ctx.play(t);
  assert.equal(ctx.calls.length,3);
  assert.equal(ctx.calls[2].url,'/api/stream/prefetch/next');
  assert.equal(ctx.calls[2].body.previous,'cache2');
  await ctx.play(195);
  assert.equal((await ctx.select()).warm,'cache3');
});

async function warmBeforePause(reply) {
  const ctx=await fixture(n=>n===1 ? media : reply(n));
  ctx.prepare();
  await tick();
  ctx.prepare();
  await tick();
  assert.equal(ctx.calls.length,2);
  assert(ctx.links.nextBytes>0);
  ctx.links.stopBuffering();
  return ctx;
}
async function resumeProgress(ctx,seconds=4) {
  for(let i=0;i<=seconds;i++) {
    if(i) ctx.advance(1000);
    ctx.prepare({currentTime:1700+i});
    await tick();
  }
}

test('长暂停后仅媒体到期，先等画面持续前进，复用有效地址限速补读',async()=>{
  const ctx=await warmBeforePause(n=>n===2 ? {...oldWarm,ttl:180000} : newWarm);
  ctx.advance(240000);
  ctx.links.resumeAfterPause(240000);
  assert.equal(ctx.links.nextBytes,0);
  for(let i=0;i<6;i++) {
    ctx.advance(1000);
    ctx.prepare();
  }
  assert.equal(ctx.calls.length,2);
  ctx.links.stopBuffering();
  await resumeProgress(ctx,2);
  assert.equal(ctx.calls.length,2);
  ctx.advance(1000);
  ctx.prepare({currentTime:1703});
  await tick();
  assert.equal(ctx.calls.length,3);
  assert.equal(ctx.calls[2].url,'/api/stream/prefetch/next');
  assert.equal(ctx.calls[2].body.url,media.url);
  assert(ctx.calls[2].body.bytesPerSecond<=524288);
  assert.equal((await ctx.select()).warm,'new');
});

test('暂停两小时后两集地址同时失效，先刷新当前集，再重新取下一集地址和视频',async()=>{
  const ctx=await warmBeforePause(n=>[null,oldWarm,media,updated,newWarm][n-1]);
  ctx.advance(7200000);
  ctx.links.resumeAfterPause(7200000);
  assert.equal(ctx.calls.length,2);
  await ctx.links.resolve(line,line.eps[0],{refresh:true,resumeNext:line.eps[1],signal:new AbortController().signal});
  assert.deepEqual(ctx.calls.slice(2).map(c=>[c.body.id,c.priority]),[['one','auto']]);
  await resumeProgress(ctx);
  assert.deepEqual(ctx.calls.slice(3).map(c=>[c.body.id,c.priority]),[['two','low'],[undefined,'low']]);
  assert.equal(ctx.calls[3].url,playUrl+'&refresh=1');
  assert.equal(ctx.calls[4].body.url,updated.url);
  assert.equal((await ctx.select()).warm,'new');
});

test('有效缓存只查本地，被淘汰才补读；当前集重新挂流仍保留同一候选',async()=>{
  for (const available of [true,false]) {
    const ctx=await warmBeforePause(n=>[null,oldWarm,media,{available},newWarm][n-1]);
    ctx.advance(600000);
    ctx.links.resumeAfterPause(600000);
    await ctx.links.resolve(line,line.eps[0],{refresh:true,resumeNext:line.eps[1],signal:new AbortController().signal});
    await resumeProgress(ctx,6);
    assert.equal(ctx.calls[3].body.checkOnly,true);
    assert.equal(ctx.calls[3].body.warm,'old');
    assert.equal(ctx.calls.length,available ? 4 : 5);
    assert.equal((await ctx.select()).warm,available ? 'old' : 'new');
  }
});

test('短暂停跨越缓存截止时间也能恢复，缓冲不足、暂停、拖动中均不抢读',async()=>{
  const ctx=await warmBeforePause(n=>n===2 ? {...oldWarm,ttl:20000} : newWarm);
  ctx.advance(10000);
  ctx.links.resumeAfterPause(10000);
  await resumeProgress(ctx,2);
  assert.equal(ctx.calls.length,2);
  ctx.links.stopBuffering();
  ctx.advance(10000);
  ctx.links.resumeAfterPause(10000);
  for(let i=0;i<12;i++) {
    ctx.advance(1000);
    ctx.prepare({...partial(i,3),paused:i<3,seeking:i===5});
  }
  assert.equal(ctx.calls.length,2);
  await resumeProgress(ctx,6);
  assert.equal(ctx.calls.length,3);
  assert.equal((await ctx.select()).warm,'new');
});

test('暂停打断下载后用原有地址再准备一次，过时的下载结果不覆盖新缓存',async()=>{
  const old=Promise.withResolvers();
  const ctx=await fixture(n=>[media,old.promise,newWarm][n-1]);
  ctx.prepare();
  await tick();
  ctx.prepare();
  ctx.links.stopBuffering();
  assert(ctx.calls[1].signal.aborted);
  ctx.advance(240000);
  ctx.links.resumeAfterPause(240000);
  await resumeProgress(ctx);
  assert.equal(ctx.calls.length,3);
  assert.equal(ctx.calls[2].body.url,media.url);
  old.resolve(oldWarm);
  await tick();
  assert.equal((await ctx.select()).warm,'new');
});

test('暂停前续期次数用尽，长暂停恢复后仍可在片尾两分钟以外重建缓存',async()=>{
  const ctx=await longEpisode(n=>[media,oldWarm,null,null,updated,newWarm][n-1]);
  for(let t=1680;t<1790;t++) await ctx.play(t);
  assert.equal(ctx.calls.length,4);
  ctx.links.stopBuffering();
  ctx.advance(7200000);
  ctx.links.resumeAfterPause(7200000);
  for(let t=1790;t<=1810;t++) await ctx.play(t);
  assert.equal(ctx.calls.length,6);
  assert.equal((await ctx.select()).warm,'new');
});

test('恢复检查未完成时手动切集不等待，旧检查不能干扰当前选择',async()=>{
  const pending=Promise.withResolvers();
  const ctx=await warmBeforePause(n=>n===2 ? oldWarm : pending.promise);
  ctx.advance(120000);
  ctx.links.resumeAfterPause(120000);
  await resumeProgress(ctx,5);
  assert.equal(ctx.calls.length,3);
  assert(ctx.calls[2].body.checkOnly);
  assert.equal((await ctx.select()).warm,'old');
  assert(ctx.calls[2].signal.aborted);
  pending.resolve({available:false});
  await tick();
  assert.equal(ctx.links.nextBytes,0);
});

test('暂停导致短期分片缓存过期后可补读，仍然使用有效的播放地址',async()=>{
  const ctx=await fixture(n=>n===1 ? pan : {bytes:500,warm:'job'+n,ttl:180000},
    undefined,()=>({inputBps:25000000,mediaBps:5000000}));
  await watchEarly(ctx);
  ctx.advance(200000);
  assert.equal(ctx.links.nextBytes,0);
  ctx.prepare({...partial(207,45),duration:5400});
  assert.equal(ctx.calls.length,2);
  ctx.prepare();
  await tick();
  assert.equal(ctx.calls.length,3);
  assert.equal(ctx.calls[2].url,'/api/stream/prefetch/next');
  assert(!ctx.calls[2].body.early);
  ctx.advance(240000);
  ctx.prepare();
  await tick();
  assert.equal(ctx.calls.length,4);
  assert.equal(ctx.calls[3].url,'/api/stream/prefetch/next');
  assert.equal((await ctx.select()).warm,'job4');
});

test('长片播放超过直链有效期，临近片尾重新解析并预读，替换早期地址',async()=>{
  const ctx=await fixture(n=>n===1 ? media : n===3 ? pan : {bytes:600,warm:'job'+n,ttl:1800000},
    undefined,()=>({inputBps:25000000,mediaBps:5000000}));
  await watchEarly(ctx);
  ctx.advance(1850000);
  ctx.prepare();
  await tick();
  ctx.prepare();
  await tick();
  assert.equal(ctx.calls[2].url,playUrl+'&refresh=1');
  assert.equal(ctx.calls[3].body.url,pan.url);
  assert.equal((await ctx.select()).warm,'job4');
});

test('解析就绪后等待本集缓冲充足才预读，卡顿时取消且不丢失播放地址', async () => {
  const pending = Promise.withResolvers();
  const { prepare, calls, select } = await fixture(n => n === 1 ? pan : pending.promise);
  prepare();
  await tick();
  prepare(partial(0, 18));
  prepare({ ...enough, paused: true });
  prepare({ ...enough, seeking: true });
  prepare(partial(0, 30, 2));
  assert.equal(calls.length, 1);
  prepare(enough);
  prepare(enough);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/stream/prefetch/next');
  assert.deepEqual(calls[1].body, { ...pan, headers: {}, hls: false, position: 0, capBytes: 8 * 1048576, ttl: 1800000 });
  assert.equal(calls[1].priority, 'low');
  prepare({ buffered: { length: 1, start: () => 1690, end: () => 1702 } });
  assert(calls[1].signal.aborted);
  prepare(enough);
  const hit = await select();
  assert.equal(hit.data, pan);
  assert.equal(hit.preparedBytes, 0);
  assert.equal(calls.length, 2);
  pending.reject(Error('cancelled'));
});

test('手动提前切集不等待未完成的网盘预读，预读失败仍可用已解析地址', async () => {
  for (const failure of [true, false]) {
    const pending = Promise.withResolvers();
    const { prepare, calls, select } = await fixture(n => n === 1 ? pan : pending.promise);
    prepare();
    await tick();
    prepare(enough);
    if (failure) pending.reject(Error('timeout'));
    const hit = await select();
    assert.equal(calls.length, 2);
    assert.equal(hit.data, pan);
    assert(calls[1].signal.aborted);
    pending.resolve({ bytes: 1048576 });
    assert.equal(hit.preparedBytes, 0);
  }
});

test('普通直链、HLS 和更多网盘代理按实际格式预读，保留请求头和窗口标识', async () => {
  for (const result of [media, { ...pan, format: 'hls' }, { url: pan.url + '.m3u8' },
    { url: pan.url.replace('quark', 'xunlei') }, { url: pan.url.replace('tvbox-engine.invalid', 'example.test') }]) {
    const { prepare, calls, select } = await fixture(n => n === 1 ? result : { bytes: 25, warm: 'unique', ttl: 60000 });
    prepare();
    await tick();
    prepare(enough);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.url, result.url);
    assert.deepEqual(calls[1].body.headers, result.header || {});
    assert.equal(calls[1].body.hls, !!result.format || result.url.endsWith('.m3u8'));
    assert.equal((await select()).warm, 'unique');
  }
});

test('显式直播和内部非媒体接口不预读', async () => {
  for (const result of [{ ...media, live: true }, { url: 'http://tvbox-engine.invalid/website/api/status' }]) {
    const { prepare, calls } = await fixture(() => result);
    prepare();
    await tick();
    prepare(enough);
    assert.equal(calls.length, 1);
  }
});

test('按缓冲余量控制 2、4、8 MiB，传入实际起播点，过期后不使用已淘汰的缓存', async () => {
  for (const [ahead, cap] of [[20, 2], [32, 4], [45, 8], [100, 8]]) {
    const { prepare, calls, advance, select, links } = await fixture(
      n => n === 1 ? media : { bytes: 100, warm: 'short', ttl: 1000 }, () => ({ position: 35 }),
      () => ({inputBps:42000000, mediaBps:4000000}));
    for (let i = 0; i <= 6; i++) {
      if (i) advance(1000);
      prepare(partial(i, ahead));
      await tick();
      if (calls.length === 2) break;
    }
    assert.equal(calls[1].body.capBytes, cap * 1048576);
    assert.equal(calls[1].body.bytesPerSecond, ahead < 100 ? 1048576 : undefined);
    assert.equal(calls[1].body.position, 35);
    assert.equal(links.nextBytes, 100);
    advance(1001);
    assert.equal(links.nextBytes, 0);
    const link = await select();
    assert(link.fromCache && !link.warm && !link.preparedBytes);
  }
});

test('原生内核 HLS 预读下一集，缓冲不足时中止尚未完成的取链', async () => {
  const hls = { url:'https://example.test/hls.m3u8' };
  const native = await fixture(n => n === 1 ? hls : { hls: true, warm: 'native', bytes: 2048, ttl: 60000 });
  native.prepare();
  await tick();
  native.prepare(enough);
  assert.equal(native.calls.length, 2);
  assert.equal(native.calls[1].body.hls, true);
  assert.equal((await native.select()).warm, 'native');
  const waiting = Promise.withResolvers();
  const current = await fixture(() => waiting.promise);
  current.prepare();
  current.links.stopBuffering();
  assert(current.calls[0].signal.aborted);
  waiting.resolve(media);
  await tick();
  assert.equal(current.calls.length, 1);
});
