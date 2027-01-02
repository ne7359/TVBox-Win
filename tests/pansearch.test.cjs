'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { httpRequest } = require('../lib/sources/http');
const {
  normalizePanSearchConfig,
  buildPanSourceConfig,
  createPanSearchEngine,
  isDirectMediaUrl,
  normalizedPan,
  panFromUrl
} = require('../lib/sources/pansearch');

function readJson(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(null); }
    });
  });
}

async function fixture(t, handler) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readJson(req) : null;
    const out = await handler({ req, url, body });
    res.writeHead(out?.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out?.json ?? out));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

function config(root, extra = {}) {
  return normalizePanSearchConfig({
    baseUrl: root,
    searchPath: '/search?q={q}&page={page}&pageSize={pageSize}&pan={pan}&exact={exact}',
    detailPath: '/detail/{id}',
    linkPath: '/link',
    linkMethod: 'POST',
    linkBody: { id: '{id}' },
    ...extra
  });
}

test('网盘资源协议按配置请求搜索接口并映射分页和目录摘要', async t => {
  const seen = [];
  const root = await fixture(t, ({ req, url }) => {
    seen.push({ query: Object.fromEntries(url.searchParams), header: req.headers['x-config-test'] });
    return {
      data: [
        {
          id: 'ivo9snnlvzzo722rlpbo608f',
          title: '示例电影',
          type: 'quark',
          menu: '示例电影\n└─ 第一季',
          createdAt: '2026-10-02T09:26:40.905Z'
        },
        {
          id: 'emw3ijwt2h4eibbppmzq3426',
          title: '示例电影 27集',
          type: 'baidu',
          cat: '国剧',
          createdAt: '2026-12-01T00:00:00.000Z'
        },
        { id: 'pikpak12345', title: '过滤 PikPak', type: 'pikpak' },
        { id: 'bad/id', title: '过滤无效 ID', type: 'quark' }
      ],
      page: 2,
      totalPages: 4,
      total: 12
    };
  });
  const site = {
    name: '测试网盘',
    _pansearch: config(root, { headers: { 'X-Config-Test': 'yes' } })
  };
  const engine = createPanSearchEngine({ request: httpRequest });
  const page = await engine.engineCall(site, 'search', { wd: '示例电影', pg: 2 });
  assert.deepEqual(page, {
    list: [
      {
        vod_id: 'psr:ivo9snnlvzzo722rlpbo608f',
        vod_name: '示例电影',
        vod_pic: '',
        vod_remarks: '夸克网盘 · 2026-10-02'
      },
      {
        vod_id: 'psr:emw3ijwt2h4eibbppmzq3426',
        vod_name: '示例电影 27集',
        vod_pic: '',
        vod_remarks: '百度网盘 · 国剧 · 2026-12-01'
      }
    ],
    page: 2,
    pagecount: 4,
    total: 12,
    limit: 10
  });
  assert.deepEqual(seen[0], {
    query: { q: '示例电影', page: '2', pageSize: '10', pan: 'all', exact: 'true' },
    header: 'yes'
  });
});

test('详情按配置取元数据和分享链接，推送选集与播放沿用通用链路', async t => {
  const pushed = [];
  const played = [];
  const root = await fixture(t, async ({ req, url, body }) => {
    if (req.method === 'GET' && url.pathname === '/detail/abc12345') {
      return {
        data: {
          id: 'abc12345',
          title: '示例电影',
          type: 'quark',
          status: 1,
          menu: '示例电影\n└─ 01.mp4'
        }
      };
    }
    if (req.method === 'POST' && url.pathname === '/link') {
      assert.deepEqual(body, { id: 'abc12345' });
      return { url: 'https://pan.quark.cn/s/share123' };
    }
    return { status: 404, json: { message: 'not found' } };
  });
  const engine = createPanSearchEngine({
    request: httpRequest,
    pushDetail: async url => {
      pushed.push(url);
      return {
        vod_play_from: '夸克原画',
        vod_play_url: '正片$episode-file-id',
        vod_pic: 'https://img.example/poster.jpg'
      };
    },
    pushPlay: async (id, flag) => {
      played.push([id, flag]);
      return { url: 'http://gateway/proxy/video' };
    }
  });
  const site = { name: '测试网盘', _pansearch: config(root) };
  const detail = await engine.engineCall(site, 'detail', { id: 'psr:abc12345' });
  assert.deepEqual(pushed, ['https://pan.quark.cn/s/share123']);
  assert.equal(detail.list[0].vod_name, '示例电影');
  assert.equal(detail.list[0].vod_play_from, '夸克原画');
  assert.equal(detail.list[0].vod_play_url, '正片$episode-file-id');
  assert.match(detail.list[0].vod_content, /分享链接/);
  assert.match(detail.list[0].vod_content, /01\.mp4/);
  const play = await engine.engineCall(site, 'play', { id: 'episode-file-id', flag: '夸克原画' });
  assert.deepEqual(played, [['episode-file-id', '夸克原画']]);
  assert.equal(play.url, 'http://gateway/proxy/video');
});

test('直链生成单集，阿里分享保留提取码，失败只返回原链接和可读提示', async t => {
  let mode = 'direct';
  let pushedUrl = '';
  const root = await fixture(t, async ({ req, url, body }) => {
    if (req.method === 'POST' && url.pathname === '/link') {
      if (body.id === 'ali123456') return { url: 'https://www.alipan.com/s/Example', password: 'ab12' };
      if (mode === 'magnet') return { url: 'magnet:?xt=urn:btih:0123456789abcdef' };
      if (mode === 'fail') return { url: 'https://pan.quark.cn/s/gone123' };
      return { url: 'https://cdn.example/movie.mp4?token=abc' };
    }
    if (req.method === 'GET' && url.pathname.startsWith('/detail/')) {
      const id = url.pathname.split('/').pop();
      return {
        data: {
          id,
          title: id === 'ali123456' ? '阿里资源' : '直链资源',
          type: id === 'ali123456' ? 'ali' : 'quark',
          status: 1,
          menu: ''
        }
      };
    }
    return { status: 404, json: { message: 'not found' } };
  });
  const engine = createPanSearchEngine({
    request: httpRequest,
    pushDetail: async url => {
      pushedUrl = url;
      if (mode === 'fail') throw Error('分享已取消 41011 privatevalue');
      return { vod_play_from: '阿里云盘', vod_play_url: '正片$ali-ep' };
    },
    pushPlay: async () => ({ url: 'unused' })
  });
  const site = { name: '测试网盘', _pansearch: config(root) };

  const direct = await engine.engineCall(site, 'detail', { id: 'psr:direct12345' });
  assert.equal(direct.list[0].vod_play_from, '视频直链');
  assert.equal(direct.list[0].vod_play_url, '正片$https://cdn.example/movie.mp4?token=abc');
  assert.deepEqual(await engine.engineCall(site, 'play', { id: 'https://cdn.example/movie.mp4?token=abc' }), {
    url: 'https://cdn.example/movie.mp4?token=abc', parse: 0
  });

  const ali = await engine.engineCall(site, 'detail', { id: 'psr:ali123456' });
  assert.equal(ali.list[0].vod_play_from, '阿里云盘');
  assert.match(pushedUrl, /^https:\/\/www\.alipan\.com\/s\/Example\?pwd=ab12$/);

  mode = 'magnet';
  const magnet = await engine.engineCall(site, 'detail', { id: 'psr:direct12345' });
  assert.match(magnet.error, /磁力链接/);
  assert.match(magnet.shareUrl, /^magnet:/);

  mode = 'fail';
  const failed = await engine.engineCall(site, 'detail', { id: 'psr:direct12345' });
  assert.match(failed.error, /已失效|已被取消/);
  assert.equal(failed.shareUrl, 'https://pan.quark.cn/s/gone123');
  assert.doesNotMatch(failed.error, /privatevalue|41011/);
});

test('配置校验拒绝危险地址、未知占位符和非法请求头，并生成可保存本地配置', () => {
  assert.throws(() => normalizePanSearchConfig({
    baseUrl: 'file:///tmp/api', searchPath: '/search?q={q}', linkPath: '/link'
  }), /HTTP/);
  assert.throws(() => normalizePanSearchConfig({
    baseUrl: 'https://api.example', searchPath: '/search?q={unknown}', linkPath: '/link'
  }), /占位符/);
  assert.throws(() => normalizePanSearchConfig({
    baseUrl: 'https://api.example', searchPath: '/search?q={q}', linkPath: '/link',
    headers: { 'Bad Header': 'x' }
  }), /请求头名称/);
  assert.throws(() => normalizePanSearchConfig({
    baseUrl: 'https://api.example', searchPath: '/search?q={q}', linkPath: '/link',
    headers: { Host: 'elsewhere.test' }
  }), /不允许自定义请求头/);
  assert.throws(() => normalizePanSearchConfig({
    baseUrl: 'https://api.example', searchPath: '/search', linkPath: '/link',
    searchMethod: 'POST', searchBody: JSON.stringify({ q: '{unknown}' })
  }), /占位符/);

  const built = buildPanSourceConfig({
    baseUrl: 'https://api.example',
    searchPath: '/search?q={q}&page={page}',
    linkPath: '/link',
    linkMethod: 'GET'
  });
  assert.equal(built.name, '网盘资源 · api.example');
  assert.equal(built.config.sites[0].api, 'pansearch');
  assert.equal(built.config.sites[0].ext.baseUrl, 'https://api.example/');
  assert.equal(built.config.sites[0].ext.linkMethod, 'GET');
});

test('网盘搜索、详情和取链请求允许在首路超时后切换网络', async () => {
  const calls = [];
  const engine = createPanSearchEngine({
    request: async (url, options) => {
      calls.push({ url, options });
      const payload = url.includes('/search?')
        ? { data: [], page: 1, totalPages: 1, total: 0 }
        : url.includes('/detail/')
          ? { data: { id: 'abc12345', title: '示例', type: 'quark', status: 1 } }
          : { url: 'https://pan.quark.cn/s/share123' };
      return { statusCode: 200, body: Buffer.from(JSON.stringify(payload)) };
    },
    pushDetail: async () => ({ vod_play_from: '夸克网盘', vod_play_url: '正片$ep' }),
    pushPlay: async () => ({ url: 'http://gateway/proxy/video' })
  });
  const site = { name: '测试网盘', _pansearch: config('http://api.example') };
  await engine.engineCall(site, 'search', { wd: '示例', pg: 1 });
  await engine.engineCall(site, 'detail', { id: 'psr:abc12345' });
  assert.equal(calls.length, 3);
  assert(calls.every(call => call.options.retryOnTimeout === true));
  assert.equal(calls.find(call => call.options.method === 'POST').url, 'http://api.example/link');
});

test('网盘类型和直链识别统一规范化', () => {
  assert.equal(normalizedPan('aliyun'), 'ali');
  assert.equal(normalizedPan('new139'), '139');
  assert.equal(panFromUrl('https://pan.quark.cn/s/abc'), 'quark');
  assert.equal(panFromUrl('https://drive.uc.cn/s/abc'), 'uc');
  assert.equal(panFromUrl('https://www.alipan.com/s/abc'), 'ali');
  assert.equal(isDirectMediaUrl('https://cdn.example/a.m3u8?sign=1'), true);
  assert.equal(isDirectMediaUrl('https://pan.quark.cn/s/a.mp4'), false);
  assert.equal(isDirectMediaUrl('https://cdn.example/play?file=a.mp4'), false);
});
