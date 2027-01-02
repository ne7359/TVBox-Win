const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { listen, fetch, base } = require('./pipe-fixture.cjs');
const { handleNextEpisode, stopAll } = require('../main/gateway/prefetch');
const { handleContinuousStream } = require('../main/gateway/continuous');
const { handleStreamProxy } = require('../main/gateway/proxy');
const { pushStreamCache, clearStreams } = require('../main/gateway/stream-cache');

test('夸克短集提前读完整个文件，原生和浏览器切集、定位都不再请求网盘', { timeout: 10000 }, async t => {
  const MiB = 1024 * 1024;
  const bytes = Buffer.alloc(4360935);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const calls = [];
  const pending = Promise.withResolvers();
  const engine = http.createServer((req, res) => {
    calls.push([req.url, req.headers.range]);
    if (req.url.endsWith('ignored')) return res.writeHead(200).end('no range');
    if (req.url.endsWith('pending')) {
      pending.resolve({ closed: once(res, 'close') });
      return;
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const size = req.url.endsWith('large') ? 128 * MiB : bytes.length;
    const last = Math.min(+b, size - 1);
    const length = last + 1 - Number(a);
    res.writeHead(206, { 'content-range': 'bytes ' + a + '-' + last + '/' + size,
      'content-length': length, 'content-type': 'video/mp4' });
    res.end(size === bytes.length ? bytes.subarray(+a, last + 1) : Buffer.alloc(length));
  });
  const backend = await listen(engine);
  const gateway = http.createServer((req, res) => {
    const u = new URL(req.url, base);
    if (u.pathname === '/api/stream/prefetch/next') return handleNextEpisode(req, res);
    const serve = u.pathname.endsWith('continuous') ? handleContinuousStream : handleStreamProxy;
    serve(req, res, u.searchParams.get('url'), '{}');
  });
  await listen(gateway, base);
  t.after(() => {
    stopAll();
    clearStreams();
    for (const s of [gateway, engine]) { s.closeAllConnections(); s.close(); }
  });
  const path = '/spider/push/3/proxy/quark/';
  const warm = (url, signal) => fetch(base + '/api/stream/prefetch/next', {
    method: 'POST', body: JSON.stringify({ url }), signal
  });
  const file = backend + path + 'short?episode=53';
  assert.deepEqual(await (await warm(file)).json(), { bytes: bytes.length, total: bytes.length });
  const check = async () => (await fetch(base + '/api/stream/prefetch/next', {
    method:'POST', body:JSON.stringify({url:file,checkOnly:true,bytes:bytes.length})
  })).json();
  assert.deepEqual(await check(),{available:true});
  assert.equal(calls.length, 2);
  for (const native of [true, false]) {
    for (const offset of [0, 2011111, bytes.length - 47003]) {
      const headers = { range: 'bytes=' + offset + '-' };
      if (native) headers['x-tvbox-native'] = '1';
      const reply = await fetch(base + '/api/stream/continuous?playback=test.2&url=' + encodeURIComponent(file), { headers });
      assert.equal(reply.status, 206);
      assert.deepEqual(Buffer.from(await reply.arrayBuffer()), bytes.subarray(offset));
      assert.equal(calls.length, 2, '缓存未覆盖请求区间 ' + offset);
    }
  }
  pushStreamCache.delete(path + 'short?episode=53');
  assert.deepEqual(await check(),{available:false});
  assert.equal(calls.length,2);
  const large = await (await warm(backend + path + 'large')).json();
  assert.deepEqual(large, { bytes: 8 * MiB, total: 128 * MiB });
  assert.equal(pushStreamCache.get(path + 'large').bytes, 8 * MiB);
  assert.equal((await warm('file:///sample.mp4')).status, 400);
  assert.equal((await warm(backend + '/website/api/status')).status, 400);
  assert.equal(calls.length, 4);
  assert.equal((await (await warm(backend + path + 'ignored')).json()).bytes, 0);
  assert(!pushStreamCache.has(path + 'ignored'));
  const controller = new AbortController();
  const stopped = assert.rejects(warm(backend + path + 'pending', controller.signal), { name: 'AbortError' });
  const { closed } = await pending.promise;
  controller.abort();
  await stopped;
  await closed;
  assert(!pushStreamCache.has(path + 'pending'));
});
