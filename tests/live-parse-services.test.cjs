'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const engine = require('../lib/ext-source-engine');
const liveHealth = require('../lib/sources/live-health');
const parseService = require('../lib/sources/parse');
const { getLives, livesEngineCall } = require('../lib/sources/lives');
const { killStateWorkers } = require('../lib/sources/drpy');
const { decodeText, normalizeHeaderRules, matchHeaderRules } = require('../lib/sources/http');
const { profile } = require('../main/profile');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-services-'));
  t.after(() => {
    if (path.dirname(dir) === path.resolve(os.tmpdir())) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  return dir;
}

async function serverFor(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    server,
    root: `http://127.0.0.1:${server.address().port}`
  };
}

test('直播体检只读取有界前缀、限制数量并持久化脱敏结果', { timeout: 8000 }, async t => {
  let highClosed = false;
  let highBytes = 0;
  let directHits = 0;
  let secondHits = 0;
  const { root } = await serverFor(t, (req, res) => {
    const url = new URL(req.url, 'http://local.test');
    if (url.pathname === '/high.m3u8') {
      const head = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160\n';
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      const timer = setInterval(() => {
        if (res.destroyed || highBytes > 200000) return clearInterval(timer);
        const chunk = 'x'.repeat(1024);
        highBytes += Buffer.byteLength(chunk);
        res.write(chunk);
      }, 5);
      res.write(head);
      res.on('close', () => {
        highClosed = true;
        clearInterval(timer);
      });
      return;
    }
    if (url.pathname === '/low.m3u8') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nlow.ts');
    }
    if (url.pathname === '/direct.ts') {
      directHits++;
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      res.write(Buffer.alloc(8192, 0x47));
      return;
    }
    if (url.pathname === '/second.m3u8') {
      secondHits++;
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nsecond.ts');
    }
    res.writeHead(404).end('not found');
  });

  const dir = tempDir(t);
  liveHealth.configure({ dataRoot: dir });
  liveHealth.clear();
  const high = root + '/high.m3u8';
  const low = root + '/low.m3u8';
  const bad = root + '/bad.m3u8';
  const direct = root + '/direct.ts';

  const map = await liveHealth.probe([
    { url: high },
    { url: low },
    { url: bad },
    { url: direct }
  ], { force: true, timeout: 3000, maxUrls: 4 });
  const highHealth = liveHealth.healthFor(high, {});
  const lowHealth = liveHealth.healthFor(low, {});
  const badHealth = liveHealth.healthFor(bad, {});
  const directHealth = liveHealth.healthFor(direct, {});

  assert.equal(Object.keys(map).length >= 4, true);
  assert.equal(highHealth.ok, true);
  assert.equal(highHealth.height, 2160);
  assert.equal(highHealth.bandwidth, 9000000);
  assert.equal(lowHealth.ok, true);
  assert.equal(lowHealth.height, 720);
  assert.equal(badHealth.ok, false);
  assert.equal(badHealth.error, 'HTTP 404');
  assert.equal(directHealth.ok, true);
  await delay(50);
  assert.equal(highClosed, true, '读取达到上限后应主动断开长连接');
  assert(highBytes < 200000, `不应拉完整条流，实际发送 ${highBytes} 字节`);

  assert.deepEqual(
    liveHealth.rankEntries([{ url: low }, { url: bad }, { url: high }]).map(item => item.url),
    [high, low, bad]
  );

  const cachedFile = path.join(dir, 'service-cache', 'live-health.json');
  const cachedText = fs.readFileSync(cachedFile, 'utf8');
  assert.equal(cachedText.includes('/high.m3u8'), false, '缓存不应保存带令牌的原始地址');

  await liveHealth.probe([
    { url: direct },
    { url: root + '/second.m3u8' }
  ], { force: true, timeout: 2000, maxUrls: 1 });
  assert.equal(secondHits, 0, 'force 也不能绕过单次 URL 数量上限');
});

test('同名直播频道跨源合并，详情优先返回体检可用的高清线路', { timeout: 8000 }, async t => {
  const { root } = await serverFor(t, (req, res) => {
    const url = new URL(req.url, 'http://local.test');
    if (url.pathname === '/a.m3u') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end([
        '#EXTM3U',
        '#EXTINF:-1 group-title="•央视",CCTV-1',
        root + '/low.m3u8'
      ].join('\n'));
    }
    if (url.pathname === '/b.txt') {
      return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end([
        '其它,#genre#',
        'CCTV1,' + root + '/high.m3u8',
        'CCTV-1,' + root + '/high.m3u8'
      ].join('\n'));
    }
    if (url.pathname === '/low.m3u8') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nlow.ts');
    }
    if (url.pathname === '/high.m3u8') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nhigh.ts');
    }
    if (url.pathname === '/empty') return res.writeHead(200).end('');
    res.writeHead(404).end();
  });

  const dir = tempDir(t);
  engine.init({ dataRoot: dir });
  liveHealth.clear();
  const lives = [
    { name: '源A', url: root + '/a.m3u' },
    { name: '源B', url: root + '/b.txt', ua: 'LiveAgent/1.0' }
  ];
  const state = engine._internal.buildState(root + '/config', { sites: [], lives }, []);

  const groups = await getLives(state);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '央视');
  assert.equal(groups[0].channels.length, 1);
  const merged = groups[0].channels[0];
  assert.equal(merged.name, 'CCTV-1');
  assert.equal(merged.lines.length, 2);
  assert.deepEqual(merged.lines.map(line => line.source).sort(), ['源A', '源B']);

  const detail = await livesEngineCall(state, { _virtualLives: true }, 'detail', { id: 'g0-0' });
  const vod = detail.list[0];
  const labels = vod.vod_play_from.split('$$$');
  const urls = vod.vod_play_url.split('$$$').map(item => item.slice(item.indexOf('$') + 1));
  assert.equal(labels.length, 2);
  assert.equal(urls[0], root + '/high.m3u8');
  assert.equal(urls[1], root + '/low.m3u8');

  const played = await livesEngineCall(state, { _virtualLives: true }, 'play', {
    id: root + '/high.m3u8',
    flag: '源B'
  });
  assert.equal(played.header['User-Agent'], 'LiveAgent/1.0');
  const report = engine._internal.liveHealthReport(groups, 'g0');
  assert.equal(report.summary.channels, 1);
  assert.equal(report.summary.lines, 2);
  assert.equal(report.summary.ok, 2);
  assert.equal(report.groups[0].channels[0].lines[0].height, 1080);
  assert.equal(JSON.stringify(report).includes('/high.m3u8'), false, '体检报告不应把原始地址返回给界面');
  liveHealth.clear();
  const unknown = engine._internal.liveHealthReport(groups, 'g0');
  assert.equal(unknown.summary.unknown, 2);

  const emptyState = engine._internal.buildState(root + '/empty-config', {
    sites: [],
    lives: [{ name: '空源', url: root + '/empty' }]
  }, []);
  assert.deepEqual(await getLives(emptyState), []);
  assert.deepEqual(await getLives(emptyState), []);
});

test('全局请求头按主机匹配并覆盖 CMS 与直播请求，正文按响应字符集解码', { timeout: 10000 }, async t => {
  const requests = [];
  let root = '';
  const started = await serverFor(t, (req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (req.url === '/config') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        headers: [
          { host: '127.0.0.1', header: { 'X-Global': 'on', 'User-Agent': 'GlobalUA/1.0' } },
          { host: '*.example.invalid', header: { 'X-Other': 'secret' } }
        ],
        sites: [{
          key: 'cms',
          name: 'CMS',
          type: 1,
          api: root + '/vod',
          headers: { 'X-Site': 'yes' }
        }],
        lives: [{ name: '测试直播', url: root + '/list.m3u' }]
      }));
    }
    if (req.url === '/list.m3u') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXTINF:-1,测试频道\nhttp://127.0.0.1/live.ts');
    }
    if (req.url.startsWith('/vod')) {
      const movie = Buffer.from('b5e7d3b0', 'hex');
      const body = Buffer.concat([
        Buffer.from('{"class":[{"type_id":"1","type_name":"'),
        movie,
        Buffer.from('"}],"list":[{"vod_id":"1","vod_name":"'),
        movie,
        Buffer.from('"}]}')
      ]);
      return res.writeHead(200, { 'content-type': 'application/json; charset=gbk' }).end(body);
    }
    res.writeHead(404).end();
  });
  root = started.root;

  const dir = tempDir(t);
  engine.init({ dataRoot: dir });
  const configUrl = root + '/config';
  const home = await engine.dispatchExtSpider(configUrl, 'cms', 'home', {});
  assert.equal(home.list[0].vod_name, '电影');
  const cmsRequest = requests.find(item => item.url.startsWith('/vod'));
  assert.equal(cmsRequest.headers['x-global'], 'on');
  assert.equal(cmsRequest.headers['x-site'], 'yes');
  assert.equal(cmsRequest.headers['user-agent'], 'GlobalUA/1.0');
  assert.equal(cmsRequest.headers['x-other'], undefined);

  const state = await engine._internal.getSource(configUrl);
  const groups = await engine._internal.getLives(state);
  assert.equal(groups[0].channels[0].name, '测试频道');
  const liveRequest = requests.find(item => item.url === '/list.m3u');
  assert.equal(liveRequest.headers['x-global'], 'on');
  assert.equal(liveRequest.headers['user-agent'], 'GlobalUA/1.0');

  const html = Buffer.concat([
    Buffer.from('<meta charset="gbk"><title>'),
    Buffer.from('b5e7d3b0', 'hex'),
    Buffer.from('</title>')
  ]);
  assert.equal(decodeText(html, {}), '<meta charset="gbk"><title>电影</title>');
  const rules = normalizeHeaderRules([
    { host: '*.example.com', header: { 'X-A': '1', 'User-Agent': 'global' } },
    { host: 'api.example.com', header: { 'user-agent': 'site' } }
  ]);
  assert.deepEqual(matchHeaderRules('https://api.example.com/v', rules), {
    'X-A': '1',
    'user-agent': 'site'
  });
});

test('网页解析先读播放页，再按战绩排序解析接口并记录诊断', { timeout: 10000 }, async t => {
  const calls = [];
  let firstParserHits = 0;
  let goodParserHits = 0;
  const { root } = await serverFor(t, (req, res) => {
    const url = new URL(req.url, 'http://local.test');
    calls.push(url.pathname);
    if (url.pathname === '/share') {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(`<html><script>const vid = '${root}/from-page.m3u8';</script></html>`);
    }
    if (url.pathname === '/page') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>nothing here</html>');
    }
    if (url.pathname === '/first') {
      firstParserHits++;
      if (firstParserHits === 1) return res.writeHead(503).end('bad gateway');
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { url: root + '/from-first.mp4' } }));
    }
    if (url.pathname === '/good') {
      goodParserHits++;
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { url: root + '/from-good.mp4' } }));
    }
    res.writeHead(404).end();
  });

  const dir = tempDir(t);
  parseService.configure({ dataRoot: dir });
  parseService.resetStats();
  const parses = [
    { name: '甲', type: 1, url: root + '/first?url=' },
    { name: '乙', type: 1, url: root + '/good?url=' }
  ];

  const fromPage = await parseService.resolvePlayUrl(root + '/share', { parses, timeout: 2500 });
  assert.equal(fromPage.ok, true);
  assert.equal(fromPage.url, root + '/from-page.m3u8');
  assert.equal(fromPage.direct, false);
  assert.equal(firstParserHits + goodParserHits, 0);

  const first = await parseService.resolvePlayUrl(root + '/page', { parses, timeout: 2500 });
  assert.equal(first.ok, true);
  assert.equal(first.parseName, '乙');
  assert.equal(first.url, root + '/from-good.mp4');
  assert.deepEqual(first.attempts.map(item => item.name), ['直接从播放页里取', '甲', '乙']);
  assert.deepEqual(calls.filter(item => item !== '/share' && item !== '/page'), ['/first', '/good']);

  calls.length = 0;
  const second = await parseService.resolvePlayUrl(root + '/page', { parses, timeout: 2500 });
  assert.equal(second.ok, true);
  assert.equal(second.parseName, '乙');
  assert.deepEqual(calls, ['/page', '/good'], '成功过的解析接口应排在失败过的接口前面');
  assert.equal(firstParserHits, 1);
  assert.equal(goodParserHits, 2);

  const failed = await parseService.resolvePlayUrl(root + '/page', { parses: [], timeout: 2500 });
  assert.equal(failed.ok, false);
  assert.equal(failed.url, '');
  assert.match(failed.error, /没有找到播放地址/);

  const statsText = fs.readFileSync(path.join(dir, 'service-cache', 'parse-stats.json'), 'utf8');
  assert.equal(statsText.includes('/first'), false, '战绩文件不应保存解析接口原文');
  assert.equal(parseService.buildParseUrl('https://jx.test/?url=', 'https://v.test/a'), 'https://jx.test/?url=https%3A%2F%2Fv.test%2Fa');
  assert.equal(parseService.buildParseUrl('https://jx.test/a', 'https://v.test/a'), 'https://jx.test/a?url=https%3A%2F%2Fv.test%2Fa');
});

test('解析接口设置支持持久化自定义接口、单条测试和删除', { timeout: 10000 }, async t => {
  const dir = tempDir(t);
  const store = profile(dir);
  parseService.configure({ dataRoot: dir, profile: store });
  parseService.resetStats();
  const configParses = [{
    name: '订阅接口',
    type: 1,
    url: 'https://config.invalid/jx?url=',
    ext: { flag: ['订阅线路'] }
  }];
  let list = parseService.listParses(configParses);
  assert.deepEqual(list.map(item => item.origin), ['config']);
  assert.deepEqual(list[0].flags, ['订阅线路']);

  const { root } = await serverFor(t, (req, res) => {
    const url = new URL(req.url, 'http://local.test');
    if (url.pathname === '/parser') {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { url: 'https://media.invalid/test.mp4' } }));
    }
    res.writeHead(404).end();
  });
  const customUrl = root + '/parser?url=';
  list = parseService.addParse({
    name: '自定义接口',
    type: 1,
    url: customUrl,
    flags: ['自定义线路', '自定义线路', '']
  }, configParses);
  assert.deepEqual(list.map(item => item.origin), ['config', 'custom']);
  assert.deepEqual(list[1].flags, ['自定义线路']);
  assert.throws(
    () => parseService.addParse({ name: '重复', url: customUrl }, configParses),
    /已经存在/
  );
  assert.throws(
    () => parseService.removeParse(configParses[0].url, configParses),
    /只能删除自定义/
  );

  const reloaded = profile(dir)({ op: 'get', key: 'tvboxw_parse_interfaces' }).value;
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].url, customUrl);

  const result = await parseService.testParse(customUrl, 'https://page.invalid/play', {
    parses: configParses
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://media.invalid/test.mp4');
  const tested = parseService.listParses(configParses).find(item => item.url === customUrl);
  assert.equal(tested.stat.ok, 1);
  assert.equal(tested.stat.fail, 0);

  list = parseService.removeParse(customUrl, configParses);
  assert.deepEqual(list.map(item => item.origin), ['config']);
  assert.deepEqual(
    profile(dir)({ op: 'get', key: 'tvboxw_parse_interfaces' }).value,
    []
  );
});

test('外部源 play 自动解析播放页，明确失败时不把网页地址交给播放器', { timeout: 10000 }, async t => {
  const seen = [];
  const { root } = await serverFor(t, (req, res) => {
    const url = new URL(req.url, 'http://local.test');
    seen.push({ path: url.pathname, headers: req.headers });
    if (url.pathname === '/config') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        headers: [{ host: '127.0.0.1', header: { 'X-Parse-Global': 'yes' } }],
        sites: [
          { key: 'cms', name: 'CMS', type: 1, api: root + '/vod' },
          {
            key: 'explicit',
            name: '显式解析',
            type: 3,
            api: `js:function play(){return JSON.stringify({parse:1,url:${JSON.stringify(root + '/empty')}})}`
          }
        ],
        parses: [{ name: '解析甲', type: 1, url: root + '/parser?url=' }]
      }));
    }
    if (url.pathname === '/parser') {
      const target = url.searchParams.get('url') || '';
      if (target.includes('/empty')) return res.writeHead(502).end('parser failed');
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { url: root + '/real.mp4' } }));
    }
    if (url.pathname === '/share' || url.pathname === '/empty') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>no media here</html>');
    }
    res.writeHead(404).end();
  });

  const dir = tempDir(t);
  engine.init({ dataRoot: dir });
  const sourceState = await engine._internal.getSource(root + '/config');
  t.after(() => killStateWorkers(sourceState));
  const ok = await engine.dispatchExtSpider(root + '/config', 'cms', 'play', { id: root + '/share' });
  assert.equal(ok.error, undefined);
  assert.equal(ok.url, root + '/real.mp4');
  assert.equal(ok.parseName, '解析甲');
  assert.equal(ok.direct, false);
  assert(Array.isArray(ok.parseAttempts) && ok.parseAttempts.length >= 2);
  assert.equal(seen.find(item => item.path === '/share').headers['x-parse-global'], 'yes');
  assert.equal(seen.find(item => item.path === '/parser').headers['x-parse-global'], 'yes');

  const failed = await engine.dispatchExtSpider(root + '/config', 'explicit', 'play', { id: 'ignored' });
  assert.equal(failed.url, '');
  assert.match(failed.error, /没能换出地址|没有找到播放地址/);
});
