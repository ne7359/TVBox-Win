'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const { setImmediate: settle } = require('node:timers/promises');
const { accelerateTail } = require('../main/gateway/hls-tail');

// 长度故意不能被 3 整除。每一段都有不同字节，检查拼接时不能只比总长度。
const size = 1536 * 1024 + 1;
const first = Math.floor(size / 3), middle = Math.floor(size * 2 / 3);
const bytes = Buffer.alloc(size);
for (let i = 0; i < size; i++) bytes[i] = (i * 71 + (i >>> 8) + (i >>> 16)) & 255;
const tag = '"fixture-v1"';
let sequence = 0;

function original(headers = {}, status = 200) {
  const source = new PassThrough();
  source.statusCode = status;
  source.headers = {
    'content-length': String(size), 'content-type': 'video/mp2t',
    'accept-ranges': 'bytes', etag: tag, ...headers
  };
  return source;
}

function part({start, end}, overrides = {}, data = bytes.subarray(start, end + 1)) {
  const response = Readable.from([data]);
  response.statusCode = 206;
  response.headers = {
    'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1),
    'content-type': 'video/mp2t', etag: tag, ...overrides
  };
  return response;
}

test.beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  t.mock.method(performance, 'now', () => Date.now());
});

function fixture(t, group = '@tail-' + (++sequence)) {
  const source = original(), controller = new AbortController(), calls = [];
  const readRange = (start, end, validator, signal) => new Promise((resolve, reject) => {
    calls.push({start, end, validator, signal, resolve, reject});
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const output = accelerateTail(source, { duration: 4, group, signal: controller.signal, readRange });
  const result = buffer(output);
  result.catch(() => {}); // 主动关闭时 buffer() 会报告流未读完。
  t.after(() => {
    controller.abort();
    output.destroy();
    source.destroy();
  });
  let sent = 0;
  async function writeTo(offset) {
    source.write(bytes.subarray(sent, offset));
    sent = offset;
    await settle();
  }
  async function start() {
    await writeTo(8192);
    t.mock.timers.tick(699);
    await settle();
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(calls.map(c => [c.start,c.end,c.validator]),
      [[first,middle-1,tag],[middle,size-1,tag]]);
  }
  function finishOriginal() { source.end(bytes.subarray(sent)); }
  return {source, output, controller, calls, result, start, writeTo, finishOriginal};
}

test('HLS 只加速长度可知、允许区间且有强版本标识的普通 TS 分片', () => {
  for (const [headers, status = 200, duration = 4] of [
    [{},206], [{},404], [{'content-length':undefined}], [{'content-length':'1048575'}],
    [{'content-length':'4194305'}], [{'content-type':'application/octet-stream'}],
    [{'content-type':'application/vnd.apple.mpegurl'}], [{'accept-ranges':'none'}],
    [{'content-encoding':'gzip'}], [{etag:undefined}], [{etag:'W/"weak"'}], [{etag:'unquoted'}],
    [{},200,0], [{},200,0.5], [{},200,13]
  ]) {
    const source = original(headers,status);
    const stream = accelerateTail(source, {
      duration, group:'@skip', signal:new AbortController().signal, readRange:assert.fail
    });
    assert.equal(stream,source,JSON.stringify([headers,status,duration]));
    source.destroy();
  }
});

test('HLS 原片先出数据，两段尾部逆序到达仍能完成，字节与原片完全一致', {timeout:3000}, async t => {
  const f = fixture(t);
  await f.start();
  const [a,b] = f.calls;
  b.resolve(part(b));
  await settle();
  a.resolve(part(a));
  await settle();
  await f.writeTo(first);
  assert.deepEqual(await f.result,bytes);
});

test('HLS 原流越过交界点后补流才完成，不重复发送重叠区', {timeout:3000}, async t => {
  const f = fixture(t);
  await f.start();
  const [a,b] = f.calls;
  await f.writeTo(first + 12345);
  b.resolve(part(b));
  a.resolve(part(a));
  await settle();
  assert(f.source.destroyed, '原流已超过首段，应由补流接管最后部分');
  assert.deepEqual(await f.result,bytes);
});

test('HLS 版本、区间、声明长度或实际字节不符都回退原流', {timeout:4000}, async t => {
  const failures = [
    r => Object.assign(part(r), {statusCode:200}),
    r => Object.assign(part(r), {statusCode:416}),
    r => part(r,{etag:'"new-version"'}),
    r => part(r,{etag:undefined}),
    r => part(r,{'content-encoding':'gzip'}),
    r => part(r,{'content-range':`bytes ${r.start+1}-${r.end}/${size}`}),
    r => part(r,{'content-range':`bytes ${r.start}-${r.end}/${size+1}`}),
    r => part(r,{'content-length':String(r.end-r.start)}),
    r => part(r,{},bytes.subarray(r.start,r.end)),
    r => part(r,{},bytes.subarray(r.start,r.end+2)),
    () => { throw Error('模拟区间请求失败'); }
  ];
  for (const fail of failures) {
    const f = fixture(t);
    await f.start();
    const [a,b] = f.calls;
    // 若校验错误，输出必然包含有意填入的错误尾部。
    b.resolve(part(b,{},Buffer.alloc(b.end-b.start+1,0xee)));
    try { a.resolve(fail(a)); } catch (e) { a.reject(e); }
    await settle();
    await f.writeTo(first+200);
    f.finishOriginal();
    assert.deepEqual(await f.result,bytes,fail.toString());
  }
});

test('HLS 快速响应和主流提前结束时不发补取', async t => {
  const fast = fixture(t), done = fixture(t);
  await fast.writeTo(400*1024); // 未过三分之一，但已经快于播放消耗。
  done.finishOriginal();
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(fast.calls.length,0);
  assert.equal(done.calls.length,0);
  fast.finishOriginal();
  assert.deepEqual(await fast.result,bytes);
  assert.deepEqual(await done.result,bytes);
});

test('HLS 同一播放组内只补一片，原流先结束时取消所有未完成区间', async t => {
  const group='@shared-'+(++sequence);
  const one=fixture(t,group), two=fixture(t,group);
  await one.writeTo(8000);
  await two.writeTo(8000);
  t.mock.timers.tick(700);
  await settle();
  assert.deepEqual([one.calls.length,two.calls.length].sort(),[0,2]);
  one.finishOriginal();
  two.finishOriginal();
  assert.deepEqual(await one.result,bytes);
  assert.deepEqual(await two.result,bytes);
  assert([...one.calls,...two.calls].every(c=>c.signal.aborted));
});

test('HLS 跳转或换集的取消信号会打断两段在途请求，不再追加旧数据', async t => {
  const f=fixture(t);
  await f.start();
  f.controller.abort();
  await settle();
  assert(f.calls.every(c=>c.signal.aborted));
  assert(f.source.destroyed && f.output.destroyed);
  assert.equal(f.output.errored,null);
});

test('HLS 下游先关闭时立即取消定时器和已经发出的区间请求', async t => {
  const early = fixture(t);
  early.output.destroy();
  await settle();
  t.mock.timers.tick(1000);
  assert.equal(early.calls.length,0);
  assert(early.source.destroyed);
  const late = fixture(t);
  await late.start();
  late.output.destroy();
  await settle();
  assert(late.source.destroyed && late.calls.every(c=>c.signal.aborted));
  assert.equal(late.output.errored,null);
});

test('HLS 原流提前断开且首段尚有缺口时，不得把不连续的尾段当成成功', async t => {
  const f = fixture(t);
  await f.start();
  for (const c of f.calls) c.resolve(part(c));
  await settle();
  f.source.destroy();
  await assert.rejects(f.result);
});

test('HLS 已备好尾部但还在等原片前缀时，同组不再分配第二份尾部', async t => {
  const group = '@holding-'+(++sequence);
  const firstStream=fixture(t,group);
  await firstStream.start();
  for (const c of firstStream.calls) c.resolve(part(c));
  await settle();
  const second = fixture(t,group);
  await second.writeTo(8192);
  t.mock.timers.tick(700);
  await settle();
  assert.equal(second.calls.length,0);
  second.finishOriginal();
  await firstStream.writeTo(first);
  assert.deepEqual(await firstStream.result,bytes);
  assert.deepEqual(await second.result,bytes);
  const third = fixture(t,group);
  await third.start();
  third.finishOriginal();
  assert.deepEqual(await third.result,bytes);
});

test('HLS 下游背压导致原流暂停时，不把它误判成上游慢片', async t => {
  const source=original(), controller=new AbortController();
  let calls=0;
  const output=accelerateTail(source, {
    duration:4, group:'@blocked', signal:controller.signal,
    readRange:async()=>{calls++;throw Error('不应补取');}
  });
  t.after(()=>controller.abort());
  // 下游暂不读。128 KiB 大于流的高水位，但低于 700ms 的速率检查阈值。
  source.write(bytes.subarray(0,128*1024));
  await settle();
  assert(output.writableNeedDrain);
  t.mock.timers.tick(700);
  await settle();
  assert.equal(calls,0);
  const result=buffer(output);
  source.end(bytes.subarray(128*1024));
  assert.deepEqual(await result,bytes);
});

test('HLS 不同播放组并发补取最多占三个名额', async t => {
  const jobs = Array.from({length:4},()=>fixture(t));
  await Promise.all(jobs.map(f=>f.writeTo(8192)));
  t.mock.timers.tick(700);
  await settle();
  assert.deepEqual(jobs.map(f=>f.calls.length).sort(),[0,2,2,2]);
  for(const f of jobs) f.finishOriginal();
  for(const f of jobs) assert.deepEqual(await f.result,bytes);
});
