'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { profile } = require('../main/profile');
const { initBackupImport } = require('../main/backup-import');
const { listen } = require('./pipe-fixture.cjs');

const old = { config: { sites: { list: [] } }, settings: { showTranscode: true } };
const next = { pan: { quark: { cookie: 'fixture' } }, settings: { showTranscode: false } };
const migration = (profile, engine) => ({ type: 'tvbox-win', version: 1, profile, engine });
const input = data => ({ files: [{ text: async () => JSON.stringify(data) }], value: '选择了文件' });
function event(url = 'tvbox://app/settings#tab=data') {
  const senderFrame = { url };
  return { senderFrame, sender: { mainFrame: senderFrame } };
}
function fixture(t, engine) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-backup-'));
  t.after(() => {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && /^tvbox-backup-\w{6}$/.test(path.basename(root))) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const store = profile(root);
  let invoke;
  const ipcMain = { handle(channel, fn) {
    assert.equal(channel, 'app:import-backup');
    invoke = fn;
  } };
  initBackupImport({ ipcMain, root, profile: store, engine });
  const run = (kind, data) => invoke(event(), kind, JSON.stringify(data));
  const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const dir = path.join(root, 'userdata', 'backups');
  return { root, store, dir, invoke, run, read };
}

test('备份导入限定设置页，格式或任一偏好无效时不读写引擎、不落盘', async t => {
  let calls = 0;
  const { root, invoke, run } = fixture(t, async () => { calls++; return old; });
  assert.throws(() => invoke(event('https://example.invalid/settings'), 'config', '{}'), /非应用/);
  await assert.rejects(invoke(event('tvbox://app/player'), 'config', '{}'), /设置中心/);
  for (const bad of [null, [], {}, { profile: {}, settings: {} }, { other: true }, { pan: [] },
    { settings: {} }, { config: {} }, { config: { name: '其他应用' } }, { settings: { other: true } },
    { config: { sites: { list: [null] } } }, { _meta: { updatedAt: 1 } },
    { config: 'url' }, { sites: [], settings: {} }, { urls: [] }, { store: [] }, migration({}, next)]) {
    assert.match((await run('config', bad)).error, /配置库/);
  }
  for (const bad of [next, migration([]), migration({}), migration({ tvboxw_settings: null }, next),
    migration({ tvboxw_settings: {}, tvbox_search_history: [1] }, next), migration({ unknown: [] }, next),
    migration({ tvboxw_settings: {} }, { sites: [] }), { ...migration({}), absentProfileKeys: ['unknown'] }]) {
    assert.ok((await run('migration', bad)).error);
  }
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('本地源校验 URL、内容和内容 ID，合法的旧版订阅和本地源能共同迁移', async t => {
  const { root, run, store } = fixture(t, () => { throw Error('不应调用引擎'); });
  const localConfig = { sites: [{ key: 'demo', api: 'https://example.invalid' }], lives: [], parses: [] };
  const url = require('../main/source-import').localId(JSON.stringify(localConfig));
  const key = 'tvbox_user_sources';
  for (const source of [null, {}, { url: ' ' }, { url: 1 }, { url }, { url, localConfig: {} },
    { url, localConfig: { sites: [] } }, { url, localConfig: { sites: [{ key: 'changed' }] } },
    { url: 'https://example.invalid', localConfig }]) {
    assert.match((await run('migration', migration({ [key]: [source] }))).error, /本地源/);
  }
  assert.deepEqual(fs.readdirSync(root), []);
  const sources = [{ url, localConfig }, { url: 'builtin://node' }, { url: 'https://example.invalid' }];
  assert.ok((await run('migration', migration({ [key]: sources }))).backup);
  assert.deepEqual(store({ op: 'get', key }).value, sources);
});

test('初次导入时的空库快照可以恢复，普通空 JSON 被拒绝', async t => {
  let db = {};
  const { run, read } = fixture(t, async value => value ? (db = value) : db);
  for (const kind of ['config', 'migration']) {
    const first = await run(kind, kind === 'config' ? next : migration({}, next));
    assert.deepEqual(db, next);
    assert.match((await run(kind, kind === 'config' ? {} : migration({}, {}))).error, /配置库/);
    const second = await run(kind, read(first.backup));
    assert.ok(second.backup);
    assert.deepEqual(db, {});
  }
});

test('配置导入走私有管道，在覆盖前生成可直接重新导入的独立文件', async t => {
  const { dir, run, read, invoke } = fixture(t);
  let db = old;
  const backups = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/website/api/db/json') {
      return res.end(JSON.stringify({ code: 0, data: db }));
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/website/api/db');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, backups.length + 1);
    backups.push(files.find(name => !backups.includes(name)));
    assert.deepEqual(read(path.join('userdata', 'backups', backups.at(-1))), db);
    let text = '';
    for await (const chunk of req) text += chunk;
    db = JSON.parse(text);
    res.end('{"code":0}');
  });
  await listen(server);
  t.after(() => server.close());
  const result = await invoke(event(), 'config', '\uFEFF' + JSON.stringify(next));
  assert.deepEqual(db, next);
  assert.deepEqual(read(result.backup), old);
  const second = await run('config', read(result.backup));
  assert.deepEqual(db, old);
  assert.deepEqual(read(second.backup), next);
  assert.deepEqual(read(result.backup), old);
});

test('迁移备份可以恢复改写项并移除原先不存在的键，纯本地迁移不需要引擎', async t => {
  let calls = 0;
  const { root, store, run, read } = fixture(t, () => { calls++; });
  store({ op: 'put', key: 'tvboxw_settings', value: { seekStep: 10 }, revision: 0 });
  const data = { tvboxw_settings: { seekStep: 15 }, tvbox_search_history: ['片名'] };
  const first = await run('migration', migration(data));
  const snapshot = read(first.backup);
  assert.deepEqual(snapshot.profile, { tvboxw_settings: { seekStep: 10 } });
  assert.deepEqual(snapshot.absentProfileKeys, ['tvbox_search_history']);
  assert.deepEqual(store({ op: 'get', key: 'tvbox_search_history' }).value, ['片名']);
  const second = await run('migration', snapshot);
  assert.deepEqual(read(second.backup).profile, data);
  assert.deepEqual(profile(root)({ op: 'get', key: 'tvboxw_settings' }).value, { seekStep: 10 });
  assert.equal(store({ op: 'get', key: 'tvbox_search_history' }).value, null);
  assert.equal(fs.existsSync(path.join(root, 'userdata', 'tvbox_search_history.json')), false);
  assert.equal(calls, 0);
});

test('迁移写入中途失败，已写偏好、原本不存在的键和引擎配置均恢复，修订号不变', async t => {
  let db = old;
  const { store, root, run, dir } = fixture(t, async value => value ? (db = value) : db);
  const key = 'tvboxw_settings';
  store({ op: 'put', key, revision: 0, value: { seekStep: 10 } });
  const before = store({ op: 'get', key });
  fs.mkdirSync(path.join(root, 'userdata', 'tvbox_play_history.json.tmp'));
  const result = await run('migration', migration({
    [key]: { seekStep: 15 }, tvbox_search_history: ['新片'], tvbox_play_history: []
  }, next));
  assert.match(result.error, /已保留原数据/);
  assert.deepEqual(db, old);
  assert.deepEqual(store({ op: 'get', key }), before);
  assert.deepEqual(profile(root)({ op: 'get', key }).value, before.value);
  assert.equal(profile(root)({ op: 'get', key: 'tvbox_search_history' }).value, null);
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('引擎在替换后报错会尝试还原，回滚失败明确提示备份位置，偏好始终未写入', async t => {
  let db = old, failRollback = false;
  const { store, dir, run } = fixture(t, async value => {
    if (!value) return db;
    if (failRollback || value.pan) { db = value; throw Error('模拟超时'); }
    db = value;
  });
  const pack = migration({ tvboxw_favorites: [] }, next);
  assert.match((await run('migration', pack)).error, /已保留原数据/);
  assert.deepEqual(db, old);
  failRollback = true;
  assert.match((await run('migration', pack)).error, /无法确认已完整恢复.*TVBoxWin-/);
  assert.equal(store({ op: 'get', key: 'tvboxw_favorites' }).value, null);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('本地备份失败阻止写入，重复导入及并发改写不会覆盖其他窗口的新数据', async t => {
  const key = 'tvboxw_settings';
  let writes = 0;
  const { dir, run, store } = fixture(t, async value => {
    if (!value) return old;
    if (++writes === 1) store({ op: 'put', key, revision: 0, value: { seekStep: 20 } });
  });
  fs.mkdirSync(path.dirname(dir));
  fs.writeFileSync(dir, '阻止创建目录');
  assert.match((await run('config', next)).error, /无法创建本地备份/);
  assert.equal(writes, 0);
  fs.unlinkSync(dir);
  const task = run('migration', migration({ [key]: { seekStep: 5 } }, next));
  assert.match((await run('config', next)).error, /正在导入/);
  assert.match((await task).error, /其他窗口/);
  assert.equal(writes, 2);
  assert.equal(store({ op: 'get', key }).value.seekStep, 20);
});

test('渲染层误选、取消和失败不广播，提交成功后按导入内容各广播一次', async t => {
  const messages = [];
  let calls = 0, error = '失败';
  const Channel = global.BroadcastChannel;
  global.BroadcastChannel = class { postMessage(msg) { messages.push(msg.type); } };
  global.window = { addEventListener() {}, tvboxNative: { importBackup: async () => { calls++; return { error, backup: '已备份' }; } } };
  global.confirm = () => false;
  global.document = {
    createElement: () => ({ setAttribute() {}, append() {}, addEventListener() {}, appendChild() {} }),
    createTextNode: s => s, body: { dataset: {}, appendChild() {} }, querySelector: () => null
  };
  t.mock.method(global, 'setTimeout', () => {});
  t.after(() => {
    global.BroadcastChannel = Channel;
    delete global.window;
    delete global.confirm;
    delete global.document;
  });
  const { importBackup } = await import('../renderer/js/settings/import-backup.js');
  assert.equal(await importBackup('config', input(next)), false);
  global.confirm = () => true;
  assert.equal(await importBackup('config', input({ sites: [] })), false);
  assert.equal(calls, 0);
  assert.equal(await importBackup('config', input(next)), false);
  assert.deepEqual(messages, []);
  error = null;
  assert.equal(await importBackup('migration', input(migration({}, next))), true);
  assert.deepEqual(messages, ['builtin-sites-changed', 'config-changed']);
  messages.length = 0;
  assert.equal(await importBackup('migration', input(migration({ tvboxw_settings: {} }))), true);
  assert.equal(calls, 3);
  assert.deepEqual(messages, ['config-changed']);
});
