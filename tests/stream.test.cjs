const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const {Readable}=require('node:stream');
const transport=require('../lib/transport');
delete process.env.TVBOX_WIN_PORT;
delete process.env.TVBOX_WIN_BACKEND_PORT;
const { rawBackendStream } = require('../main/gateway/backend-stream');
const { handleContinuousStream } = require('../main/gateway/continuous');
const { clearStreams, pushStreamCache } = require('../main/gateway/stream-cache');

const MiB = 1024 * 1024;
async function bind(s,origin) {
  s.listen(transport.socketPath(origin));
  await once(s,'listening');
  assert.equal(typeof s.address(),'string');
}
function fetchFixture(url,opts) {
  return new Promise((resolve,reject)=>{
    transport.get(url,opts,response=>{
      const body=Readable.toWeb(response,{strategy:{highWaterMark:1}});
      resolve(new Response(body,{status:response.statusCode,headers:response.headers}));
    }).once('error',reject);
  });
}
async function fixture(t, serve, options = {}) {
  const calls = [];
  const upstream = http.createServer((req, res) => {
    calls.push(req.headers.range);
    serve(req, res, calls.length);
  });
  await bind(upstream,transport.ENGINE);
  const proxy = http.createServer((req, res) => {
    if (req.url === '/continuous') return handleContinuousStream(req, res, 'http://localhost/demo', '{}');
    rawBackendStream(res, { pathWithQuery: '/media', srcHeaders: { range: req.headers.range }, ...options });
  });
  await bind(proxy,transport.GATEWAY);
  t.after(() => {
    for (const s of [proxy, upstream]) { s.closeAllConnections(); s.close(); }
    clearStreams();
  });
  const url=transport.GATEWAY;
  const read = (range, path = '/media', timeout = 3000) => fetchFixture(url + path, {
    headers: { Range: 'bytes=' + range }, signal: AbortSignal.timeout(timeout)
  });
  return { read, calls, url };
}
test('原画分块响应支持多块、跨包的 CRLF、扩展字段与尾部，缓存和原始字节一致', async t => {
  const { read, calls } = await fixture(t, async (_req, res) => {
    const sock = res.socket;
    for (const line of [
      'HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-8/100\r\nTran',
      'sfer-Encoding: chunked\r\nConnection: close\r\n\r\n3;test=true\r',
      '\nabc\r', '\n3\r\ndef\r\n', '3\r\n', 'ghi\r\n0\r\nX-Trailer: 1\r\n\r\n'
    ]) { sock.write(line); await wait(5); }
    sock.end();
  });
  const a = await read('0-8');
  assert.equal(a.headers.get('content-length'), '9');
  assert.equal(await a.text(), 'abcdefghi');
  const b = await read('1-7');
  assert.equal(await b.text(), 'bcdefgh');
  assert.equal(b.headers.get('x-tvbox-cache'), 'hit');
  assert.equal(calls.length, 1);
});

test('错误响应、错位区间和忽略 Range 的返回值不会成为下一次播放的缓存', async t => {
  const { read, calls } = await fixture(t, (_req, res, n) => {
    if (n === 1) return res.writeHead(503).end('rejected');
    if (n === 2) return res.writeHead(206, { 'Content-Range': 'bytes 0-7/20' }).end('badbytes');
    if (n === 3) return res.writeHead(200).end('fullfile');
    res.writeHead(206, { 'Content-Range': 'bytes 8-15/20', 'Content-Length': '8' }).end('nextdata');
  });
  for (const code of [503, 502, 200, 206]) {
    const r = await read('8-15');
    assert.equal(r.status, code);
    const text = await r.text();
    if (code === 206) assert.equal(text, 'nextdata');
  }
  assert.equal(await (await read('8-15')).text(), 'nextdata');
  assert.equal(calls.length, 4);
});

test('响应头只到一半、后端一直不结束也会超时重试并收尾', async t => {
  const { read, calls } = await fixture(t, (_req, res) => res.socket.write('HTTP/1.1 206 Partial Content\r\n'), { headTimeoutMs: 80, retryDelayMs: 20 });
  const r = await read('0-9', '/media', 2000);
  assert.equal(r.status, 504);
  await r.text();
  assert.equal(calls.length, 2);
  assert.equal(pushStreamCache.get('/media')?.runs.length || 0, 0);
});

test('连续流遇到快速重复 503 仅重试三次，不在后台无限请求', async t => {
  const { read, calls } = await fixture(t, (_req, res) => res.writeHead(503).end('busy'));
  const r = await read('0-100', '/continuous', 6500);
  await r.text();
  assert.equal(r.status, 502);
  assert.equal(calls.length, 4);
});

test('顺播逐步合并分段，随机跳转回落小段，精确请求按原始区间取数', async t => {
  const total = 48 * MiB;
  const { read, calls } = await fixture(t, (req, res) => {
    const [, start, end] = req.headers.range.match(/^bytes=(\d+)-(\d+)$/);
    const n = Number(end) - Number(start) + 1;
    res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + total, 'Content-Length': n });
    res.end(Buffer.alloc(n, Number(start) / MiB));
  });
  let pos = 0;
  for (const len of [2, 2, 4, 4]) {
    const r = await read(pos + '-' + (pos + 2147483647));
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(buf.length, len * MiB);
    assert.equal(buf[0], pos / MiB);
    pos += buf.length;
  }
  assert.equal((await (await read(24 * MiB + '-')).arrayBuffer()).byteLength, 2 * MiB);
  const before = calls.length;
  assert.equal((await (await read('0-' + (4 * MiB - 1))).arrayBuffer()).byteLength, 4 * MiB);
  // 精确区间跨相邻缓存段边界时拼接命中，不再回源。
  assert.equal(calls.length, before);
});

test('半途断开只补缺少的后缀，返回内容、缓存和字节统计均一致', async t => {
  const events = [];
  const { read, calls } = await fixture(t, (_req, res, n) => {
    const head = 'HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ';
    if (n === 1) return res.socket.end(head + '10-17/40\r\nContent-Length: 8\r\nETag: "abc"\r\n\r\nabc');
    res.socket.end(head + '13-17/40\r\nETag: "abc"\r\nTransfer-Encoding: chunked\r\n\r\n5\r\ndefgh\r\n0\r\n\r\n');
  }, { retryDelayMs: 10, stats: { record: (...e) => events.push(e) } });
  const r = await read('10-17');
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 10-17/40');
  assert.equal(await r.text(), 'abcdefgh');
  assert.equal(await (await read('10-17')).text(), 'abcdefgh');
  assert.deepEqual(calls, ['bytes=10-17', 'bytes=13-17']);
  assert.deepEqual(events.map(e => e[1]), ['recovered', 'cacheHit']);
  assert.equal(events[0][2], 8);
  assert.equal(pushStreamCache.get('/media').bytes, 8);
});

test('补流拒绝文件版本变化，重复短读也不能无限补发或污染缓存', async t => {
  const events = [];
  const { read, calls } = await fixture(t, (_req, res, n) => {
    const part = n % 2 ? '0-7/32\r\nContent-Length: 8' : '3-7/32\r\nContent-Length: 5';
    const etag = n === 2 ? 'changed' : 'same';
    res.socket.end('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ' + part +
      '\r\nETag: "' + etag + '"\r\n\r\n' + (n === 2 ? 'defgh' : 'abc'));
  }, { retryDelayMs: 10, stats: { record: (...e) => events.push(e) } });
  for (let n = 1; n <= 2; n++) {
    await assert.rejects(async () => (await read('0-7')).text());
    assert.equal(calls.length, n * 2);
    assert.equal(pushStreamCache.get('/media').bytes, 0);
    assert.equal(pushStreamCache.get('/media').runs.length, 0);
  }
  assert.deepEqual(events.map(e => e[1]), ['invalid', 'shortRead']);
  assert.equal(events.at(-1)[3] - events.at(-1)[2], 2);
});

test('取消未收到响应头的请求应立即关闭，已开始的有界分段只收尾一次', async t => {
  const events = [];
  let first;
  const requested = new Promise(resolve => { first = resolve; });
  const { url, read, calls } = await fixture(t, (_req, res, n) => {
    if (n === 1) return first();
    res.writeHead(206, { 'Content-Range': 'bytes 0-7/40', 'Content-Length': 8 });
    res.write('abc');
    setTimeout(() => res.end('defgh'), 100);
  }, { retryDelayMs: 5, stats: { record: (...e) => events.push(e) } });
  const controller = new AbortController();
  const request = fetchFixture(url + '/media', { headers: { Range: 'bytes=10-20' }, signal: controller.signal });
  await requested;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const r = await read('0-7');
  await r.body.cancel();
  for (let n = 0; n < 50 && events.length < 2; n++) await wait(20);
  assert.deepEqual(events.map(e => e[1]).sort(), ['cancelBeforeHead', 'detachedComplete']);
  assert.equal(await (await read('0-7')).text(), 'abcdefgh');
  assert.equal(calls.length, 2);
});

test('分块数据出现畸形分隔符时不能保留错误前缀', async t => {
  const { read, calls } = await fixture(t, (_req, res, n) => {
    if (n === 1) return res.socket.end('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-7/32\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nbadX\r\n');
    res.writeHead(206, { 'Content-Range': 'bytes 0-2/32', 'Content-Length': 3 }).end('abc');
  });
  await assert.rejects(async () => (await read('0-7')).text());
  assert.equal(await (await read('0-2')).text(), 'abc');
  assert.equal(calls.length, 2);
});

test('完整分段允许上游正常收尾，避免将延迟 end 的分段误记为提前关闭', async t => {
  let finished = false;
  const { read } = await fixture(t, (_req, res) => {
    res.writeHead(206, { 'Content-Range': 'bytes 0-7/80', 'Content-Length': 8 });
    res.once('finish', () => { finished = true; });
    res.write('12345678');
    setTimeout(() => res.end(), 35);
  });
  assert.equal(await (await read('0-7')).text(), '12345678');
  for (let i = 0; i < 30 && !finished; i++) await wait(10);
  assert(finished);
});

test('播放器距片尾只剩 65063121 字节时继续分段，不一次性发出超长闭区间', async t => {
  const total = 340 * MiB;
  const offset = total - 65063121;
  const { read, calls } = await fixture(t, (req, res) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
    if (b - a + 1 > 4 * MiB) return res.writeHead(400).end();
    res.writeHead(206, { 'Content-Range': 'bytes ' + a + '-' + b + '/' + total,
      'Content-Length': b - a + 1 }).end(Buffer.alloc(b - a + 1, 71));
  }, { playback: 'session' });
  const res = await read(offset + '-' + (total - 1));
  assert.equal(res.status, 206);
  assert.equal((await res.arrayBuffer()).byteLength, 2 * MiB);
  assert.deepEqual(calls, ['bytes=' + offset + '-' + (offset + 2 * MiB - 1)]);
});

test('媒体正文停摆时补齐缺失的后缀且只重试一次', async t => {
  const events = [];
  const { read, calls } = await fixture(t, (_req, res, n) => {
    if (n === 1) {
      res.writeHead(206, { 'Content-Range': 'bytes 12-19/20', 'Content-Length': 8 });
      res.write('abc');
      return;
    }
    res.writeHead(206, { 'Content-Range': 'bytes 15-19/20', 'Content-Length': 5 }).end('defgh');
  }, { playback: 'session', bodyTimeoutMs: 70, retryDelayMs: 5, stats: { record: (...e) => events.push(e) } });
  const response = await read('12-');
  assert.equal(await response.text(), 'abcdefgh');
  assert.equal(calls.length, 2);
  assert.equal(calls[1], 'bytes=15-19');
  assert.equal(events[0][1], 'recovered');
  assert.equal(events[0][4].resumed, true);
  assert(events[0][4].maxGapMs >= 70);
});

test('在线程仍在填充时不向另一请求交付可能被丢弃的缓存前缀', async t => {
  const { read, calls } = await fixture(t, (_req, res, n) => {
    if (n === 1) {
      res.writeHead(206, { 'Content-Range': 'bytes 0-7/20', 'Content-Length': 8 });
      res.write('bad');
      setTimeout(() => res.end('later'), 180);
      return;
    }
    res.writeHead(206, { 'Content-Range': 'bytes 0-2/20', 'Content-Length': 3 }).end('abc');
  });
  const pending = await read('0-7');
  assert.equal(await (await read('0-2')).text(), 'abc');
  assert.equal(calls.length, 2);
  await pending.arrayBuffer();
});

test('跨相邻缓存段边界的闭区间请求拼接命中，不回源', () => {
  const { serveCached } = require('../main/gateway/backend-stream');
  const entry = { total: 10, contentType: 'audio/wav', at: 0, runs: [
    { start: 0, filled: 6, done: true, buf: Buffer.from('abcdef') },
    { start: 6, filled: 4, done: true, buf: Buffer.from('ghij') }
  ] };
  let head, body;
  const res = { writeHead: (code, headers) => { head = { code, headers }; }, end: b => { body = b; } };
  assert.equal(serveCached(res, entry, { start: 4, end: 8, streaming: false }, null), true);
  assert.equal(head.code, 206);
  assert.equal(head.headers['Content-Range'], 'bytes 4-8/10');
  assert.equal(body.toString(), 'efghi');
  // 覆盖不完整时仍不命中，交给上游补齐。
  assert.equal(serveCached(res, { ...entry, total: 0 }, { start: 4, end: 12, streaming: false }, null), false);
});

test('客户端收满 Content-Length 即断开、chunked 终结块未到时，完整段仍留在缓存', async t => {
  let releaseTail;
  const { read, calls } = await fixture(t, (_req, res) => {
    const sock = res.socket;
    sock.write('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-7/20\r\n' +
      'Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n8\r\nabcdefgh\r\n');
    // 终结块迟迟不到：客户端按网关转发的 Content-Length 收满后断开，
    // 这正是 Windows CI 上预读第二段被误删、切集回源重读的竞态。
    releaseTail = () => { try { sock.end('0\r\n\r\n'); } catch {} };
  }, { preview: true });
  const first = await read('0-7');
  assert.equal(first.headers.get('content-length'), '8');
  const reader = first.body.getReader();
  let got = '';
  while (got.length < 8) {
    const { value, done } = await reader.read();
    if (done) break;
    got += Buffer.from(value).toString();
  }
  assert.equal(got, 'abcdefgh');
  await reader.cancel();
  await wait(120);
  releaseTail();
  const second = await read('2-5');
  assert.equal(await second.text(), 'cdef');
  assert.equal(second.headers.get('x-tvbox-cache'), 'hit');
  assert.equal(calls.length, 1);
});

test('预读第二段没留在缓存时，finishPan 用已校验字节物化合并段', () => {
  const { finishPan } = require('../main/gateway/episode-cache');
  const { serveCached } = require('../main/gateway/backend-stream');
  const url = 'http://localhost/spider/a/proxy/quark/skip2.wav';
  const head = { total: 10, buf: Buffer.from('abcdefghij') };
  // 只有第一段在缓存（第二段竞态丢失），跨界请求原本会回源。
  pushStreamCache.set('/spider/a/proxy/quark/skip2.wav', {
    total: 10, contentType: 'audio/wav', at: 0, bytes: 6, budget: 1 << 20,
    runs: [{ start: 0, filled: 6, done: true, buf: Buffer.from('abcdef') }]
  });
  try {
    assert.equal(finishPan(url, head), 10);
    const entry = pushStreamCache.get('/spider/a/proxy/quark/skip2.wav');
    assert.equal(entry.bytes, 10);
    let body;
    const res = { writeHead: () => {}, end: b => { body = b; } };
    assert.equal(serveCached(res, entry, { start: 4, end: 9, streaming: false }, null), true);
    assert.equal(body.toString(), 'efghij');
    // 已有段与 head 字节不一致（版本已变）时不动缓存。
    entry.runs = [{ start: 0, filled: 6, done: true, buf: Buffer.from('XXXXXX') }];
    entry.bytes = 6;
    assert.equal(finishPan(url, head), 0);
    assert.equal(entry.runs.length, 1);
  } finally {
    pushStreamCache.delete('/spider/a/proxy/quark/skip2.wav');
  }
});
