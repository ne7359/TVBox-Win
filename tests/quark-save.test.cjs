'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ensureDirectory, submitPlayback, checkTask, createPlayLinks } = require('../backend/quark-save.cjs');
const { collectMediaFiles } = require('../backend/quark-share.cjs');

const config = { fileListUrl: 'list', createDirUrl: 'create', saveDirName: '临时目录', pageSize: 2, maxPage: 3 };
const file = Object.freeze({ fid: 'episode', fileName: '035.mp4', shareId: 'share',
  stoken: 'old-share', shareFidToken: 'old-file', passcode: 'fixture' });
const rejected = { code: 41017, message: 'private server response' };
const accepted = { code: 0, data: { task_id: 'task' } };
const folder = fid => ({ fid, file: false, file_name: config.saveDirName });
const page = (list, total = list.length) => ({ data: { list }, metadata: { _total: total } });
const log = () => {};

// 未声明的请求都会中止测试，尤其不能把目录错误变成全量分享扫描或额外转存。
function fixture(t, overrides) {
  const client = { saveDirId: 'old', ensureSaveDir() { return ensureDirectory(this, config, log); } };
  for (const name of ['get', 'post', 'saveFile', 'fetchStoken', 'listMediaFiles']) {
    client[name] = t.mock.fn(overrides[name] || (() => assert.fail('意外调用 ' + name)));
  }
  client.submit = (item = file) => submitPlayback(client, item, log);
  return client;
}

test('夸克 41017 重新分页定位目录，只有 ID 更新时才重提一次，后续命中新缓存', async t => {
  const client = fixture(t, {
    get(url, params) {
      assert.equal(url, 'list');
      assert.equal(params.pdir_fid, 0);
      return params._page === 1 ? page([{ file_name: 'A' }, { file_name: 'B' }], 3) : page([folder('new')], 3);
    },
    saveFile: (_, dir) => dir === 'old' ? rejected : accepted
  });
  assert.equal(await client.submit(), 'task');
  assert.deepEqual(client.saveFile.mock.calls.map(c => c.arguments), [[file, 'old'], [file, 'new']]);
  assert.equal(await client.ensureSaveDir(), 'new');
  assert.deepEqual(client.get.mock.calls.map(c => c.arguments[1]._page), [1, 2]);
});

test('夸克 41017 目录未变时不重提，再次拒绝新目录也不循环，错误不含上游正文', async t => {
  for (const id of ['old', 'new']) {
    const client = fixture(t, { get: () => page([folder(id)]), saveFile: () => rejected });
    await assert.rejects(client.submit(), err => {
      assert.match(err.message, /^夸克转存失败（错误码 41017），/);
      assert.doesNotMatch(err.message, /private/);
      return true;
    });
    assert.equal(client.get.mock.callCount(), 1);
    assert.equal(client.saveFile.mock.callCount(), id === 'old' ? 1 : 2);
    if (id === 'new') assert(!client.saveDirId);
  }
});

test('夸克目录已被删除，并发切集只查找和重建一次，各集沿用自己的文件 ID', async t => {
  const client = fixture(t, {
    get: async () => page([]),
    async post(url, body) {
      assert.equal(url, 'create');
      assert.equal(body.file_name, config.saveDirName);
      assert.equal(body.pdir_fid, '0');
      return { data: { fid: 'created' } };
    },
    saveFile: async (item, dir) => dir === 'old' ? rejected : { data: { task_id: dir + '-' + item.fid } }
  });
  const results = await Promise.all([client.submit(), client.submit({ ...file, fid: 'next' })]);
  assert.deepEqual(results, ['created-episode', 'created-next']);
  assert.equal(client.get.mock.callCount(), 1);
  assert.equal(client.post.mock.callCount(), 1);
  assert.equal(client.saveFile.mock.callCount(), 4);
});

test('迟到的 41017 不应清掉其他播放请求已更新的目录缓存', async t => {
  const late = Promise.withResolvers();
  const client = fixture(t, {
    get: () => page([folder('new')]),
    saveFile: (item, dir) => dir === 'new' ? accepted : item.fid === 'episode' ? late.promise : rejected
  });
  const first = client.submit();
  assert.equal(await client.submit({ ...file, fid: 'next' }), 'task');
  late.resolve(rejected);
  assert.equal(await first, 'task');
  assert.equal(client.get.mock.callCount(), 1);
  assert.equal(client.saveDirId, 'new');
});

test('夸克根目录存在同名普通文件时，不用它作目录，不创建或删除文件', async t => {
  const client = fixture(t, {
    get: () => page([{ ...folder('plain'), file: true, file_type: 1 }]),
    saveFile: () => rejected
  });
  await assert.rejects(client.submit(), /同名文件/);
  assert.equal(client.saveFile.mock.callCount(), 1);
  assert(!client.saveDirId);
});

test('夸克明确提示分享凭证失效时仅按原 fid 更新，不能取同名剧集的凭证', async t => {
  const other = { fid: 'another-season', name: file.fileName, shareFidToken: 'other' };
  const target = { fid: file.fid, name: file.fileName, shareFidToken: 'new-file', parentId: 'season-1' };
  for (const files of [[other, target], [other]]) {
    const client = fixture(t, {
      fetchStoken: () => 'new-share',
      listMediaFiles: () => files,
      saveFile: item => item.stoken === 'old-share' ? { msg: 'share_fid_token 已失效' } : accepted
    });
    if (files.includes(target)) {
      assert.equal(await client.submit(), 'task');
      assert.deepEqual(client.saveFile.mock.calls[1].arguments,
        [{ ...file, stoken: 'new-share', shareFidToken: 'new-file', parentId: 'season-1' }, 'old']);
    } else {
      await assert.rejects(client.submit(), /^Error: 夸克转存失败，原文件已变更/);
      assert.equal(client.saveFile.mock.callCount(), 1);
    }
    assert.deepEqual(client.fetchStoken.mock.calls.map(c => c.arguments), [['share', 'fixture']]);
    assert.deepEqual(client.listMediaFiles.mock.calls.map(c => c.arguments), [['share', 'new-share']]);
  }
});

test('转存请求断连时不重放，目录读取失败后手动重试可以重新查询', async t => {
  const disconnected = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
  const client = fixture(t, { saveFile: async () => { throw disconnected; } });
  await assert.rejects(client.submit(), { code: 'ECONNRESET' });
  assert.equal(client.saveFile.mock.callCount(), 1);
  const retry = fixture(t, { get: () => page([folder('current')]) });
  retry.saveDirId = '';
  retry.get.mock.mockImplementationOnce(async () => { throw disconnected; });
  await assert.rejects(retry.ensureSaveDir(), { code: 'ECONNRESET' });
  assert.equal(await retry.ensureSaveDir(), 'current');
  assert.equal(retry.get.mock.callCount(), 2);
});

test('夸克转存任务明确失败时立即报告，等待与成功状态均不报错', () => {
  for (const status of [0, 1, 2]) assert.doesNotThrow(() => checkTask({ data: { status } }));
  assert.throws(() => checkTask({ data: { status: 3 } }), /^Error: 夸克转存失败，/);
  assert.throws(() => checkTask({ ...rejected, data: { status: '3' } }), /夸克转存失败（错误码 41017）/);
  assert.throws(() => checkTask({ code: 41017, message: '文件不存在', data: { status: 3 } }), /文件不存在/);
  assert.throws(() => checkTask({ message: '文件不存在 https://example.com/private', data: { status: 3 } }), /请检查原文件/);
});

test('夸克本人分享只读取当前文件，不创建目录、转存、轮询或清理原文件', async t => {
  const client = fixture(t, { get: () => ({ data: { share: { is_owner: 1 }, list: [
    { fid: file.fid, file: true }, { fid: 'second', file: true }
  ] } }) });
  await collectMediaFiles(client, file.shareId, file.stoken, {
    url: 'list', normalize: (row, path) => ({ ...row, name: row.fid, path }), isMedia: () => true, join: () => ''
  });
  client.ensureSaveDir = t.mock.fn();
  client.querySaveFid = t.mock.fn();
  client.deleteQuietly = t.mock.fn();
  client.waitPlayLinksReady = t.mock.fn(async id => {
    if (id !== file.fid) throw Error('取流失败');
    return { downUrl: 'https://media.example/original' };
  });
  client.playHeaders = async () => ({});
  const open = input => createPlayLinks(client, input, 'cache', 'all', log);
  assert.equal((await open(file)).playUrl, 'https://media.example/original');
  await assert.rejects(open({ ...file, fid: 'second' }), /取流失败/);
  assert.deepEqual(client.waitPlayLinksReady.mock.calls.map(c => c.arguments[0]), ['episode', 'second']);
  for (const method of ['ensureSaveDir','saveFile','querySaveFid','deleteQuietly']) {
    assert.equal(client[method].mock.callCount(), 0);
  }
});

test('只有夸克明确返回本人分享提示才允许直接读取，用户输入标记和其他 41017 不生效', async t => {
  const ownReply = { code: 41017, message: '用户禁止转存自己的分享' };
  for (const [reply, allowed] of [[ownReply,true], [rejected,false], [{...ownReply,code:40001},false]]) {
    const client = fixture(t, { get: () => page([folder('old')]), saveFile: () => reply });
    client.waitPlayLinksReady = t.mock.fn(async () => ({ playUrl: 'https://media.example/test' }));
    client.playHeaders = async () => ({});
    client.querySaveFid = t.mock.fn();
    client.deleteQuietly = t.mock.fn();
    const open = createPlayLinks(client, { ...file, own: true, is_owner: 1 }, 'cache', 'all', log);
    if (allowed) {
      await open;
      assert.equal(client.get.mock.callCount(), 0);
      assert.equal(client.waitPlayLinksReady.mock.calls[0].arguments[0], file.fid);
    } else {
      await assert.rejects(open, /夸克转存失败/);
      assert.equal(client.waitPlayLinksReady.mock.callCount(), 0);
    }
    assert.equal(client.saveFile.mock.callCount(), 1);
    assert.equal(client.querySaveFid.mock.callCount(), 0);
    assert.equal(client.deleteQuietly.mock.callCount(), 0);
  }
});

test('即便转存任务意外返回原文件 ID，也不能将它当作临时副本删除', async t => {
  const client = fixture(t, { saveFile: () => accepted });
  client.querySaveFid = async () => file.fid;
  client.deleteQuietly = t.mock.fn();
  await assert.rejects(createPlayLinks(client, file, 'cache', 'all', log), /未能确认临时副本/);
  assert.equal(client.deleteQuietly.mock.callCount(), 0);
});

test('内置夸克引擎实际调用目录恢复、任务检查和临时文件清理', async () => {
  const fs = require('node:fs');
  const { createRequire } = require('node:module');
  const entry = process.env.TVBOX_QA_ENTRY || require.resolve('../backend/index.js');
  const source = fs.readFileSync(entry, 'utf8');
  const start = source.indexOf('var y1=class{');
  const end = source.indexOf('function Da0(', start);
  assert(start >= 0 && end > start);
  const Quark = require('node:vm').runInNewContext(source.slice(start, end) + ';y1', {
    require: createRequire(entry), lr: log, gr: { ...config, taskUrl: 'poll', taskRetry: 20, saveFileUrl: 'save' },
    Vg: class { put() {} }
  });
  const api = new Quark({});
  const saved = [], removed = [];
  let polls = 0;
  api.saveDirId = 'old';
  api.get = async url => {
    if (url === 'list') return page([folder('current')]);
    assert.equal(url, 'poll');
    return ++polls === 1
      ? { data: { status: 1, save_as: { save_as_top_fids: ['temporary-copy'] } } }
      : { code: 41009, data: { status: 3 } };
  };
  api.post = async (url, body) => {
    assert.equal(url, 'save');
    saved.push([body.pdir_fid, body.to_pdir_fid]);
    return body.to_pdir_fid === 'old' ? rejected : accepted;
  };
  api.waitPlayLinksReady = async () => ({ playUrl: 'https://video.example/test' });
  api.playHeaders = async () => ({});
  api.deleteQuietly = async id => removed.push(id);
  const result = await api.createPlayLinks({ ...file, parentId: 'season-1' }, 'test', 'all');
  assert.equal(result.playUrl, 'https://video.example/test');
  assert.deepEqual(saved, [['season-1', 'old'], ['season-1', 'current']]);
  await assert.rejects(api.createPlayLinks(file, 'test', 'all'), /夸克转存失败（错误码 41009）/);
  assert.deepEqual(saved.at(-1), ['0', 'current']);
  assert.equal(polls, 2);
  assert.deepEqual(removed, ['temporary-copy']);
});
