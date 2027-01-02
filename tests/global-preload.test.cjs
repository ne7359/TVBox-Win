'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { listen, fetch, base } = require('./pipe-fixture.cjs');
const { handleNextEpisode, stopAll } = require('../main/gateway/prefetch');
const { handleContinuousStream } = require('../main/gateway/continuous');
const { handleStreamProxy } = require('../main/gateway/proxy');
const { streamURL } = require('../main/gateway/runtime');
const { openPreparedHls, openGatewayHls } = require('../main/gateway/mpv-hls');

function readNative(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, method, agent:false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

const MiB = 1048576;
const headers = { Referer: 'https://fixture.test/' };
async function setup(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.url, req.headers.range, req.headers.referer]);
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const gateway = http.createServer((req, res) => {
    const u = new URL(req.url, base);
    if (u.pathname.endsWith('/prefetch/next')) return handleNextEpisode(req, res);
    const serve = u.pathname.endsWith('continuous') ? handleContinuousStream : handleStreamProxy;
    serve(req, res, u.searchParams.get('url'), u.searchParams.get('headers'));
  });
  await listen(gateway, base);
  t.after(() => {
    stopAll();
    for (const s of [gateway, server]) { s.closeAllConnections(); s.close(); }
  });
  const warm = async (path, options = {}, signal) => (await fetch(base + '/api/stream/prefetch/next', {
    method: 'POST', body: JSON.stringify({ url: origin + path, headers, ...options }), signal
  })).json();
  const stream = (path, id, continuous = false) => streamURL(origin + path, JSON.stringify(headers), continuous) + '&warm=' + id;
  return { requests, warm, stream, origin };
}
function file(req, res, bytes, extra = {}) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = Number(range?.[1] || 0);
  const last = Math.min(Number(range?.[2] || bytes.length - 1), bytes.length - 1);
  res.writeHead(range ? 206 : 200, { 'content-type': 'video/mp4', 'content-length': last - start + 1,
    ...(range && { 'content-range': 'bytes ' + start + '-' + last + '/' + bytes.length }), ...extra });
  res.end(bytes.subarray(start, last + 1));
}

test('恢复播放只在本地核对缓存标识、请求头、地址和大小，不触发上游访问', async t=>{
  const {warm,requests}=await setup(t, (req,res)=>file(req,res,Buffer.alloc(150000,1)));
  const result=await warm('/ep.mp4');
  const check={checkOnly:true,warm:result.warm,bytes:result.bytes};
  assert.deepEqual(await warm('/ep.mp4',check),{available:true});
  assert.deepEqual(await warm('/other.mp4',check),{available:false});
  assert.deepEqual(await warm('/ep.mp4',{...check,headers:{}}),{available:false});
  assert.deepEqual(await warm('/ep.mp4',{...check,bytes:800}),{available:false});
  stopAll();
  assert.deepEqual(await warm('/ep.mp4',check),{available:false});
  assert.equal(requests.length,1);
});

test('普通直链短集在浏览器和原生内核均可本地读取，严格隔离地址、请求头、预读批次', async t => {
  const bytes = Buffer.alloc(4 * MiB + 511, 13);
  bytes.fill(77, 2 * MiB);
  const { warm, stream, requests, origin } = await setup(t, (req, res) => {
    if (req.url === '/play') return res.writeHead(302, { location: '/movie' }).end();
    file(req, res, bytes);
  });
  const result = await warm('/play');
  assert.equal(result.bytes, bytes.length);
  assert(result.warm);
  assert.equal(requests.length, 4);
  assert(requests.every(r => r[2] === headers.Referer));
  for (const offset of [0, 2011111, bytes.length - 200]) {
    const res = await fetch(stream('/play', result.warm, true), { headers: { range: 'bytes=' + offset + '-', 'x-tvbox-native': '1' } });
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(offset));
  }
  assert.equal(requests.length, 4);
  for (const url of [stream('/movie', result.warm), stream('/movie', 'wrong'),
    streamURL(origin + '/play', '{}') + '&warm=' + result.warm]) {
    const res = await fetch(url, { headers: { range: 'bytes=0-31' } });
    assert.equal(res.headers.get('x-tvbox-cache'), null);
    await res.arrayBuffer();
  }
  assert.equal(requests.length, 8);
});

test('大文件有上限，前缀与后续网络区间连续交付，不支持 Range 时放弃无界响应', async t => {
  const bytes = Buffer.alloc(9 * MiB + 100);
  for (let i = 0; i < bytes.length; i += 1024) bytes[i] = (i / 1024) % 251;
  const { warm, stream, requests } = await setup(t, (req, res) => {
    if (req.url === '/ignored') return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': bytes.length }).end(bytes);
    if (req.url === '/small') return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 128 }).end(bytes.subarray(0, 128));
    if (req.url === '/html') return res.writeHead(200, { 'content-type': 'text/html' }).end('no video');
    file(req, res, bytes);
  });
  const result = await warm('/long', { capBytes: 4 * MiB });
  assert.equal(result.bytes, 4 * MiB);
  const res = await fetch(stream('/long', result.warm, true), { headers: { range: 'bytes=0-' } });
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  // 后续区间可以并发到达，不能重读已缓存前缀。
  const starts = requests.slice(2).map(r => Number(r[1].match(/^bytes=(\d+)/)[1]));
  assert.equal(Math.min(...starts), 4 * MiB);
  assert.equal((await warm('/ignored')).bytes, 0);
  assert.equal((await warm('/html')).bytes, 0);
  assert.equal((await warm('/small')).bytes, 128);
});

test('多档 HLS 跟随跳转，从跳片头点预读初始化片和后续三片，播放时复用清单和媒体', async t => {
  const { warm, stream, requests } = await setup(t, (req, res) => {
    if (req.url === '/master') return res.writeHead(302, { location: '/p/master.m3u8' }).end();
    if (req.url === '/p/master.m3u8') return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=910000\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=220000\nlo.m3u8\n');
    if (req.url === '/p/lo.m3u8') return res.end('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n' +
      Array.from({ length: 8 }, (_, i) => '#EXTINF:5.0,\nclip' + i + '.m4s\n').join('') + '#EXT-X-ENDLIST\n');
    res.writeHead(200, { 'content-type': 'video/mp4' }).end(req.url);
  });
  const result = await warm('/master', { hls: true, position: 12 });
  assert.equal(result.hls, true);
  assert.deepEqual(requests.map(r => r[0]), ['/master', '/p/master.m3u8', '/p/lo.m3u8', '/p/init.mp4',
    '/p/clip2.m4s', '/p/clip3.m4s', '/p/clip4.m4s']);
  const master = await (await fetch(stream('/master', result.warm) + '&hls=playlist')).text();
  const sub = master.trim().split('\n').at(-1);
  const media = await (await fetch(base + sub)).text();
  const fragments = media.split('\n').filter(line => line.startsWith('/api/stream'));
  const init = media.match(/URI="([^"]+)"/)[1];
  for (const uri of [init, ...fragments.slice(2, 5)]) {
    const response = await fetch(base + uri);
    assert.equal(response.headers.get('x-tvbox-cache'), 'hit');
    assert.equal(await response.text(), new URL(new URL(uri, base).searchParams.get('url')).pathname);
  }
  assert.equal(requests.length, 7);
});

test('HLS 分离音频、连续字节范围、初始化段按清单取用，不提前读密钥', async t => {
  const { warm, stream, requests } = await setup(t, (req, res) => {
    if (req.url === '/master.m3u8') return res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="a.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=120000,AUDIO="a"\nv.m3u8\n');
    if (req.url === '/v.m3u8') return res.end('#EXTM3U\n#EXT-X-MAP:URI="v.mp4",BYTERANGE="40@0"\n' +
      '#EXTINF:5,\n#EXT-X-BYTERANGE:64@40\nv.mp4\n#EXTINF:5,\n#EXT-X-BYTERANGE:64\nv.mp4\n#EXT-X-ENDLIST\n');
    if (req.url === '/a.m3u8') return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:10,\na.aac\n#EXT-X-ENDLIST\n');
    file(req, res, Buffer.alloc(1024, 5));
  });
  const result = await warm('/master.m3u8', { hls: true });
  assert(result.warm);
  assert.deepEqual(requests.map(r => r[0]), ['/master.m3u8', '/v.m3u8', '/v.mp4', '/v.mp4', '/a.m3u8', '/a.aac', '/v.mp4']);
  assert.deepEqual(requests.filter(r => r[0] === '/v.mp4').map(r => r[1]), ['bytes=0-39', 'bytes=40-103', 'bytes=104-167']);
  const reply = await fetch(stream('/v.mp4', result.warm) + '&hls=asset', { headers: { range: 'bytes=104-167' } });
  assert.equal(reply.headers.get('x-tvbox-cache'), 'hit');
  assert.equal((await reply.arrayBuffer()).byteLength, 64);
});

test('MPV 仅接管同地址、同请求头的点播缓存，清单可续读，关闭后回环入口失效', async t => {
  const { warm, stream, origin, requests } = await setup(t, (req, res) => {
    if (req.url === '/index.m3u8') return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=600000\nhi.m3u8\n');
    if (req.url === '/lo.m3u8') return res.end('#EXTM3U\n' +
      Array.from({length:6},(_,i) => '#EXTINF:2,\nsegment' + i + '.ts\n').join('') + '#EXT-X-ENDLIST\n');
    res.writeHead(200, { 'content-type':'video/mp2t' }).end('video ' + req.url);
  });
  const result = await warm('/index.m3u8', { hls:true, nativeHls:true });
  const params = new URL(stream('/index.m3u8', result.warm)).searchParams;
  for (const [key,value] of [['url',origin+'/hi.m3u8'],['warm','expired'],['headers','{}']]) {
    const mismatch = new URLSearchParams(params);
    mismatch.set(key,value);
    assert.equal(await openPreparedHls(mismatch),null);
  }
  const local = await openPreparedHls(params);
  t.after(() => local.close());
  assert.equal(new URL(local.url).hostname,'127.0.0.1');
  const master = (await readNative(local.url)).body.toString();
  assert(!master.includes('headers=') && !master.includes(result.warm));
  const variants = master.split('\n').filter(line => line.startsWith('http'));
  assert.equal(variants[1],origin+'/hi.m3u8');
  const parts = (await readNative(variants[0])).body.toString().split('\n').filter(line => line.startsWith('http'));
  assert.equal(parts[3],origin+'/segment3.ts');
  assert.equal((await readNative(parts[0])).body.toString(),'video /segment0.ts');
  const span = await readNative(parts[1],{range:'bytes=1-3'});
  assert.equal(span.code,206);
  assert.equal(span.body.toString(),'ide');
  assert.equal((await readNative(parts[2],{},'HEAD')).body.length,0);
  assert.equal((await readNative(parts[0],{range:'bytes=9999-'})).code,416);
  assert.equal((await readNative(local.url,{origin:'https://example.test'})).code,404);
  assert.equal((await readNative(local.url,{},'POST')).code,404);
  assert.equal((await readNative(local.url+'?url=test')).code,404);
  assert.equal(requests.length,5);
  local.close();
  await assert.rejects(readNative(local.url));
});

test('MPV 网关隔离私有字段，冷启动及预读命中均可跟随跳转、选档、续读未缓存分片', async t => {
  const cdnHeaders = [], seen = [];
  const cdn = http.createServer((req,res)=>{
    cdnHeaders.push(req.headers);
    res.writeHead(200,{'content-type':'video/mp2t'}).end('cdn media');
  });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(()=>{cdn.closeAllConnections();cdn.close();});
  const other = 'http://127.0.0.1:' + cdn.address().port;
  const fields = { ...headers, 'X-Test-Playback': 'test-value', Cookie: 'fixture=video', Authorization: 'test-only' };
  const { warm, origin, requests } = await setup(t,(req,res)=>{
    seen.push(req.headers);
    if (req.url === '/start.m3u8') return res.writeHead(302,{location:'/folder/main.m3u8'}).end();
    if (req.url === '/folder/main.m3u8') return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nhigh.m3u8\n');
    if (/\.m3u8$/.test(req.url)) return res.end('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n' +
      ['a.ts','b.ts',other+'/c.ts','d.ts','e.ts'].map(n=>'#EXTINF:4,\n'+n+'\n').join('') + '#EXT-X-ENDLIST\n');
    if (req.url === '/folder/d.ts') return res.writeHead(302,{location:other+'/d.ts'}).end();
    file(req,res,Buffer.from('sample media'));
  });
  const source = origin + '/start.m3u8';
  const params = new URLSearchParams({url:source,headers:JSON.stringify(fields)});
  for (const preloaded of [false, true]) {
    if (preloaded) {
      const result = await warm('/start.m3u8',{hls:true,headers:fields,nativeHls:true});
      assert(result.warm);
      params.set('warm',result.warm);
    }
    const before = requests.length;
    const local = await openGatewayHls(params);
    t.after(()=>local.close());
    const getList = async url=>{
      const response = await readNative(url,{range:'bytes=0-'});
      assert.equal(response.code,206);
      const text = response.body.toString();
      assert(!text.includes(origin) && !text.includes(other));
      assert.doesNotMatch(text,/fixture=video|test-value|test-only|headers=|\/api\/stream|warm=/);
      return text;
    };
    const master = await getList(local.url);
    const variants = master.split('\n').filter(v=>v.startsWith('http'));
    assert.equal(variants.length,2);
    const low = await getList(variants[0]);
    const media = low.split('\n').filter(v=>v.startsWith('http'));
    assert.equal((await readNative(low.match(/URI="([^"]+)"/)[1])).body.toString(),'sample media');
    for (const part of media.slice(0,2)) assert.equal((await readNative(part)).code,200);
    assert.equal((await readNative(media[2])).body.toString(),'cdn media');
    if (preloaded) assert.equal(requests.length,before);
    assert.equal((await readNative(media[3])).body.toString(),'cdn media');
    const range = await readNative(media[4],{range:'bytes=2-4'});
    assert.equal(range.code,206);
    assert.equal(range.body.toString(),'mpl');
    await getList(variants[1]);
    assert.equal((await readNative(local.url+'?url=test')).code,404);
    local.close();
    await assert.rejects(readNative(local.url));
  }
  assert(seen.length>5 && cdnHeaders.length===4);
  assert(seen.every(h=>h.cookie===fields.Cookie && h.authorization===fields.Authorization && h['x-test-playback']==='test-value'));
  assert(cdnHeaders.every(h=>!h.cookie && !h.authorization && !h['x-test-playback'] && h.referer===headers.Referer));
});

test('长请求头不会放大原生 HLS 清单，预加载与首播复用同一批缓存', async t=>{
  const { warm, requests, origin } = await setup(t,(req,res)=>{
    if (req.url==='/full.m3u8') return res.end('#EXTM3U\n' +
      Array.from({length:2000},(_,n)=>'#EXTINF:4,\nseg'+n+'.ts\n').join('') + '#EXT-X-ENDLIST\n');
    res.writeHead(200,{'content-type':'video/mp2t'}).end('fixture data');
  });
  const fields = { 'X-Playback-Options':'test'.repeat(512) };
  const result = await warm('/full.m3u8',{hls:true,headers:fields,nativeHls:true});
  assert(result.bytes > 0 && result.bytes < 256*1024);
  const params = new URLSearchParams({url:origin+'/full.m3u8',headers:JSON.stringify(fields),warm:result.warm});
  const local=await openGatewayHls(params);
  t.after(()=>local.close());
  const playlist = (await readNative(local.url)).body.toString();
  assert.equal(playlist.split('\n').filter(line=>line.startsWith('http')).length,2000);
  assert(!playlist.includes(fields['X-Playback-Options']));
  assert.equal(requests.length,4);
});

test('关闭 MPV 网关会话中止未完成的取流，不再保留本机入口', {timeout:5000}, async t=>{
  const pending = Promise.withResolvers();
  const {origin}=await setup(t, (req,res)=>pending.resolve({closed:once(res,'close')}));
  const local=await openGatewayHls(new URLSearchParams({url:origin+'/media.m3u8'}));
  t.after(()=>local.close());
  const aborted=assert.rejects(readNative(local.url));
  const {closed}=await pending.promise;
  local.close();
  await Promise.all([aborted,closed]);
});

test('改变文件版本或首段损坏不会作为预读成功，短期缓存到期自动失效', async t => {
  const bytes = Buffer.alloc(3 * MiB);
  const { warm, stream } = await setup(t, (req, res) => {
    if (req.url === '/file') return file(req, res, bytes, { etag: req.headers.range.startsWith('bytes=0-') ? '"1"' : '"2"' });
    if (req.url === '/bad.m3u8') return res.end('#EXTM3U\n#EXTINF:5,\noffline.ts\n#EXT-X-ENDLIST\n');
    if (req.url === '/offline.ts') return res.writeHead(404).end();
    file(req, res, bytes);
  });
  assert.equal((await warm('/file')).bytes, 0);
  assert.equal((await warm('/bad.m3u8', {hls: true})).bytes, 0);
  const result = await warm('/ok', {ttl: 10});
  assert(result.warm);
  await new Promise(resolve => setTimeout(resolve, 40));
  const expired = await fetch(stream('/ok', result.warm), { headers: { range: 'bytes=0-31' } });
  assert.equal(expired.headers.get('x-tvbox-cache'), null);
  await expired.arrayBuffer();
});

test('早期缓存不超过链接有效期，静态清单可以长期复用，带签名的分片保留短窗口', async t=>{
  const {warm} = await setup(t,(req,res)=>{
    if (req.url.endsWith('.m3u8')) {
      const last = req.url === '/signed.m3u8' ? 'z.ts?exp=1850000000' : 'z.ts';
      return res.end('#EXTM3U\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n#EXTINF:2,\nc.ts\n#EXTINF:2,\n'+last+'\n#EXT-X-ENDLIST\n');
    }
    file(req,res,Buffer.alloc(1024,5));
  });
  const early = {early:true,hls:true,ttl:3600000};
  assert.equal((await warm('/static.m3u8',early)).ttl,1800000);
  assert.equal((await warm('/signed.m3u8',early)).ttl,180000);
  assert.equal((await warm('/static.m3u8',{...early,ttl:61000})).ttl,61000);
  assert.equal((await warm('/static.m3u8',{...early,early:false})).ttl,180000);
  assert.equal((await warm('/movie.mp4',{...early,hls:false})).ttl,1800000);
});

test('续期仅在片源确认强版本未变后复用整份直链缓存，地址或请求头变更时重新取数据', async t=>{
  const seen = [];
  let version = '"v1"', value = 1;
  const { warm, stream } = await setup(t, (req,res)=>{
    const match=req.headers['if-none-match'];
    seen.push(match);
    if (match === version) return res.writeHead(304,{etag:version}).end();
    file(req,res,Buffer.alloc(3*MiB,value),{etag:version});
  });
  const old = await warm('/direct.mp4');
  const updated = await warm('/direct.mp4',{previous:old.warm});
  assert.equal(updated.bytes,3*MiB);
  assert.notEqual(updated.warm,old.warm);
  assert.deepEqual(seen,[undefined,undefined,'"v1"']);
  version='"v2"'; value=2;
  const changed = await warm('/direct.mp4',{previous:updated.warm});
  assert.deepEqual(seen.slice(3),['"v1"',undefined]);
  for(const [id,expected] of [[old.warm,1],[updated.warm,1],[changed.warm,2]]) {
    const response=await fetch(stream('/direct.mp4',id),{headers:{range:'bytes=3000000-3000003'}});
    assert.equal(response.headers.get('x-tvbox-cache'),'hit');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.alloc(4,expected));
  }
  await warm('/direct.mp4',{previous:changed.warm,headers:{}});
  await warm('/other.mp4',{previous:changed.warm});
  assert.deepEqual(seen.slice(5),Array(4).fill(undefined));
});

test('自适应预读的多个分片共享速率上限，取消限速等待立即为当前集让路', {timeout:6000}, async t => {
  const arrival = [];
  const first = Promise.withResolvers();
  const { warm, requests } = await setup(t, (req,res)=>{
    if (req.url.endsWith('.m3u8')) return res.end('#EXTM3U\n#EXTINF:3,\na.ts\n#EXTINF:3,\nb.ts\n#EXTINF:3,\nc.ts\n#EXT-X-ENDLIST\n');
    arrival.push(performance.now());
    if (arrival.length===4) first.resolve();
    res.writeHead(200,{'content-type':'video/mp2t'}).end(Buffer.alloc(128*1024));
  });
  const paced = await warm('/series.m3u8',{hls:true,bytesPerSecond:512*1024});
  assert(paced.bytes>=384*1024);
  assert.equal(arrival.length,3);
  assert(arrival[2]-arrival[0] >= 400,'分片没有按共享上限错开请求');
  const ac = new AbortController();
  const abort = assert.rejects(warm('/another.m3u8',{hls:true,bytesPerSecond:65536},ac.signal),{name:'AbortError'});
  await first.promise;
  await new Promise(resolve=>setTimeout(resolve,60));
  ac.abort();
  await abort;
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(requests.at(-1)[0],'/a.ts');
  assert.equal(require('../main/gateway/episode-cache').usage().active,false);
});

test('跳过直播、损坏清单，预读被取消立即关闭请求且并发窗口不抢占', { timeout: 10000 }, async t => {
  const pending = Promise.withResolvers();
  const { warm, requests } = await setup(t, (req, res) => {
    if (req.url === '/slow') return pending.resolve({ closed: once(res, 'close') });
    res.end(req.url === '/live' ? '#EXTM3U\n#EXTINF:5,\nlive.ts\n' : 'bad');
  });
  assert.equal((await warm('/live', { hls: true })).bytes, 0);
  assert.equal((await warm('/invalid', { hls: true })).bytes, 0);
  const ac = new AbortController();
  const aborted = assert.rejects(warm('/slow', {}, ac.signal), { name: 'AbortError' });
  const { closed } = await pending.promise;
  assert.equal((await warm('/other')).bytes, 0);
  assert.deepEqual(requests.map(r => r[0]), ['/live', '/invalid', '/slow']);
  ac.abort();
  await aborted;
  await closed;
});
