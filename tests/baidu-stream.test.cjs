const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const MiB = 1024 * 1024;
const block = 2 * MiB;
const session = '3a41813e-c287-4403-8b89-fb2604322aa1.1';
const total = 42 * MiB;

const {listen,fetch,base}=require('./pipe-fixture.cjs');

test('百度网盘仅对确认的慢速顺播提前一段，保持顺序并在限流时退回单路', { timeout: 14000 }, async t => {
  const calls = [];
  let active = 0, peak = 0;
  const origin = http.createServer(async (req, res) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const start = Number(a), end = Math.min(Number(b), total - 1);
    const route = req.url;
    const item = { route, start, end, overlap: active };
    calls.push(item);
    active++;
    peak = Math.max(active, peak);
    res.on('close', () => { active--; });
    if (route.includes('limit') && start === block * 2 && calls.filter(c => c.route === route && c.start === start).length === 1) {
      return res.writeHead(429).end();
    }
    if (start === block) await wait(90); // 后面的段先返回，仍须顺序交付
    const etag = route.includes('changed') && start >= block * 2 ? '"v2"' : '"v1"';
    const n = end - start + 1;
    res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + total, 'Content-Length': n, ETag: etag });
    res.end(Buffer.alloc(n, start / block + 1));
  });
  const backend=await listen(origin);
  process.env.TVBOX_PRELOAD_AUTOSTART = '0';
  const { handleStreamProxy } = require('../main/gateway/proxy');
  const { isBackendProxyStreamUrl } = require('../main/gateway/runtime');
  const { pushStreamCache, clearStreams } = require('../main/gateway/stream-cache');
  const gateway = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    handleStreamProxy(req, res, url.searchParams.get('url'), '{}');
  });
  await listen(gateway,base);
  t.after(() => {
    for (const s of [origin, gateway]) { s.closeAllConnections(); s.close(); }
    clearStreams();
  });
  const play = (path, start, end = '', id = session) => fetch(base +
    '/api/stream?playback=' + id + '&url=' + encodeURIComponent(backend + path), {
    headers: { range: 'bytes=' + start + '-' + end }, signal: AbortSignal.timeout(5300)
  });
  const prepare = async path => {
    const res = await play(path, 0);
    assert.equal((await res.arrayBuffer()).byteLength, block);
    const entry = pushStreamCache.get(path);
    assert(entry.lastRead);
    entry.lastRead.elapsedMs = 3500;
    entry.lastRead.at = Date.now();
    return entry;
  };
  const path = '/spider/muou/3/proxy/baidu/slow';
  assert(isBackendProxyStreamUrl(backend + path));
  assert(!isBackendProxyStreamUrl(backend + '/spider/biliys/3/proxy/mpd/0'));
  assert(!isBackendProxyStreamUrl('https://example.test' + path));
  await prepare(path);
  const response = await play(path, block, total - 1);
  const data = Buffer.from(await response.arrayBuffer());
  assert.equal(response.headers.get('content-range'), 'bytes ' + block + '-' + (9 * block - 1) + '/' + total);
  assert.equal(data.length, 8 * block);
  for (let i = 0; i < 8; i++) assert(data.subarray(i * block, (i + 1) * block).equals(Buffer.alloc(block, i + 2)));
  assert.equal(peak, 2);
  assert.equal(calls.length, 9);
  const fast = await play(path, 9 * block);
  assert.equal((await fast.arrayBuffer()).byteLength, block);
  pushStreamCache.get(path).lastRead.elapsedMs = 3000;
  const jump = await play(path, 15 * block);
  assert.equal((await jump.arrayBuffer()).byteLength, block);
  const exact = await play(path, 18 * block, 18 * block + 99);
  assert.equal((await exact.arrayBuffer()).byteLength, 100);
  const other = '/spider/push/proxy/quark/slow';
  await prepare(other);
  assert.equal((await (await play(other, block)).arrayBuffer()).byteLength, block);

  const limited = '/spider/muou/proxy/baidu/limit';
  const entry = await prepare(limited);
  const recovered = await play(limited, block);
  assert.equal((await recovered.arrayBuffer()).byteLength, 8 * block);
  const retries = calls.filter(c => c.route === limited && c.start === block * 2);
  assert.equal(retries.length, 2);
  assert.equal(retries[1].overlap, 0);
  assert(entry.cooldownUntil > Date.now());

  const changed = '/spider/muou/proxy/baidu/changed';
  await prepare(changed);
  const invalid = await play(changed, block);
  assert.equal(invalid.status, 502);
  await invalid.text();
});
