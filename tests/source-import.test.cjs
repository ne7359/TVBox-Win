'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { profile } = require('../main/profile');
const { initSourceImport, previewSources, readLocalConfig } = require('../main/source-import');
const engine = require('../lib/ext-source-engine');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tvbox-源导入-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return async (name, doc) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
    return file;
  };
}

function site(name) {
  return { key: 'demo', type: 1, name, api: 'https://example.invalid/vod' };
}

test('中文文件名、注释和 BOM 可导入，按内容去重并随偏好数据读取', async t => {
  const file = await fixture(t);
  const doc = { sites: [site('一站'), site('二站')], lives: null };
  const first = await file('影片 #1（中文）.JSON', '\ufeff// TVBox\n' + JSON.stringify(doc).slice(0, -1) + ',}');
  const copy = await file('另存为.json', doc);
  const other = await file('第二份.json', { sites: [site('另一站')] });
  const { sources, warnings } = await previewSources({ filePaths: [first, copy, other] });
  assert.deepEqual(sources.map(s => s.name), ['影片 #1（中文）', '第二份']);
  assert.match(warnings.join(' '), /重复/);
  assert.deepEqual(sources[0].localConfig.lives, []);
  assert.match(sources[0].url, /^tvbox-local:\/\/[a-f0-9]{64}$/);
  assert(!JSON.stringify(sources).includes(path.dirname(first)));

  const key = 'tvbox_user_sources';
  const store = profile(path.dirname(first));
  assert.throws(() => readLocalConfig(store, sources[0].url), /未找到/);
  store({ op: 'put', key, revision: 0, value: sources });
  await fs.unlink(first);
  const restored = profile(path.dirname(first));
  engine.init({ readLocalConfig: url => readLocalConfig(restored, url) });
  const one = await engine._internal.getSource(sources[0].url);
  const two = await engine._internal.getSource(sources[1].url);
  assert.deepEqual(one.sites.map(s => s.key), ['demo', 'demo_2']);
  assert.equal(one.sites[0]._engine, 'cms');
  assert.equal(two.sites[0].name, '另一站');
  assert.deepEqual(restored({ op: 'get', key }).value, sources);
  const tampered = { ...sources[0], localConfig: sources[1].localConfig };
  restored({ op: 'put', key, revision: 0, value: [tampered] });
  await assert.rejects(engine._internal.getSource(tampered.url, true), /损坏/);
});

test('本地多仓支持相对中文路径、嵌套及部分成功，限制在所选目录内', async t => {
  const file = await fixture(t);
  const outside = await file('目录外.json', { sites: [site('外部')] });
  await file('片库/分类/中文 名.json', { sites: [site('测试')] });
  await file('片库/分类/二级.json', { urls: [
    { name: '本地', url: './中文%20名.json' },
    { name: '远程', url: 'https://example.invalid/中文.json' },
    'https://example.invalid/%E4%B8%AD%E6%96%87.json',
    '../清单.json', '不存在.json'
  ] });
  const root = await file('片库/清单.json', { store: [
    { sourceName: '第一仓', sourceUrl: '.\\分类\\二级.json' },
    { name: '第二仓', urls: [{ sourceUrl: 'https://example.invalid/影视.json' }] },
    { name: '越界', url: '../目录外.json' },
    { name: '本地绝对路径', url: pathToFileURL(outside).href }, null
  ] });
  const result = await previewSources({ filePaths: [root] });
  assert.deepEqual(result.sources.map(s => s.name), ['第一仓 / 本地', '第一仓 / 远程', '第二仓 / 影视']);
  assert.equal(result.sources[0].localConfig.sites[0].name, '测试');
  assert.equal(decodeURI(result.sources[1].url), 'https://example.invalid/中文.json');
  assert.match(result.warnings.join(), /超出所选文件的目录/);
  assert.match(result.warnings.join(), /未找到文件/);
  assert.match(result.warnings.join(), /重复/);
});

test('所选清单经符号链接或 Windows 短文件名传入时，回指根清单仍识别为循环引用', async t => {
  const file = await fixture(t);
  await file('片库/分类/二级.json', { urls: [
    { name: '远程', url: 'https://example.invalid/中文.json' }, '../清单.json'
  ] });
  const root = await file('片库/清单.json', { store: [
    { sourceName: '第一仓', sourceUrl: '.\\分类\\二级.json' },
    { name: '第二仓', urls: [{ sourceUrl: 'https://example.invalid/影视.json' }] }
  ] });
  // 模拟 Windows 临时目录短文件名（RUNNER~1）：传入路径与 realpath 展开后的
  // 真实路径字符串不同，子清单回指根清单时不得重复展开、串名前缀。
  const realDir = path.dirname(path.dirname(root));
  const linkDir = realDir + '-链接';
  await fs.symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.rm(linkDir, { recursive: true, force: true }));
  const viaLink = path.join(linkDir, '片库', '清单.json');
  const result = await previewSources({ filePaths: [viaLink] });
  assert.deepEqual(result.sources.map(s => s.name), ['第一仓 / 远程', '第二仓 / 影视']);
});

test('多仓在线地址跟随后续跳转，保留全部线路，预览不下载 urls 叶子，直接聚合仍能加载', async t => {
  const paths = [];
  const server = http.createServer((req, res) => {
    const route = decodeURI(req.url);
    paths.push(route);
    const send = obj => res.end(JSON.stringify(obj));
    if (route === '/多仓.json') return res.writeHead(302, { location: '/list/root.json' }).end();
    if (route === '/list/root.json') return send({ store: [
      { sourceName: '主仓', sourceUrl: '分类/仓库.json' },
      { name: '循环', url: './root.json' },
      { name: '禁止', url: 'file:///C:/data.json' },
      { name: '无效', url: 'tvbox-local://abc' },
      { name: '失效', url: './expired' }
    ] });
    if (route === '/list/分类/仓库.json') return send({ urls: [
      ...Array.from({ length: 9 }, (_, i) => ({ name: '线路' + i, url: '../源' + i + '.json' })),
      '../源0.json', null
    ] });
    if (/^\/list\/源\d\.json$/.test(route)) return send({ sites: [site(route)] });
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const url = base + '/多仓.json';
  const preview = await previewSources({ url });
  assert.equal(preview.sources.length, 9);
  assert.equal(preview.sources[8].name, '主仓 / 线路8');
  assert.equal(decodeURI(preview.sources[8].url), base + '/list/源8.json');
  assert.match(preview.warnings.join(), /失效.*404/);
  assert.match(preview.warnings.join(), /禁止.*HTTP/);
  assert(!paths.some(p => p.startsWith('/list/源')));
  const { config } = await engine.fetchTVBoxConfig(url);
  assert.equal(config.sites.length, 9);
  assert.equal(config.sites[8].name, '/list/源8.json');
  assert.equal(paths.filter(p => p === '/list/源0.json').length, 1);
});

test('导入取消不写入，错误配置和来自渲染进程的文件路径不能作为本地源', async t => {
  const file = await fixture(t);
  const broken = await file('损坏.json', '{"sites":');
  const empty = await file('空白.json', { settings: {} });
  const loop = await file('自引用.json', { store: ['./自引用.json'] });
  await assert.rejects(previewSources({ filePaths: [empty] }), /未找到可导入/);
  await assert.rejects(previewSources({ filePaths: [loop] }), /循环引用/);
  const handlers = {};
  let chosen = null;
  initSourceImport({
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    choose: async () => chosen ? { filePaths: [chosen] } : { canceled: true }
  });
  const invoke = handlers['app:import-sources'];
  const createPan = handlers['app:create-pan-source'];
  const frame = { url: 'tvbox://app/settings' };
  const event = { sender: { mainFrame: frame }, senderFrame: frame };
  assert.equal(await invoke(event), null);
  chosen = broken;
  assert.match((await invoke(event)).error, /损坏.*JSON/);
  assert.match((await invoke(event, pathToFileURL(broken).href)).error, /HTTP/);
  assert.match((await invoke(event, broken)).error, /HTTP/);

  const created = await createPan(event, {
    name: '我的网盘资源',
    baseUrl: 'https://api.example',
    searchPath: '/search?q={q}&page={page}',
    linkPath: '/link',
    linkMethod: 'GET'
  });
  assert.match(created.url, /^tvbox-local:\/\/[a-f0-9]{64}$/);
  assert.equal(created.localConfig.sites[0].api, 'pansearch');
  assert.equal(created.localConfig.sites[0].ext.baseUrl, 'https://api.example/');
  assert.equal(created.localConfig.sites[0].ext.linkMethod, 'GET');
  assert.match((await createPan(event, { baseUrl: 'file:///tmp/api', searchPath: '/x', linkPath: '/y' })).error, /HTTP/);
});
