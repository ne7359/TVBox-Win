'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AliPan, parseShare, withPassword } = require('../backend/alipan.cjs');

function fixture(t, handler, initial = '') {
  let value = initial;
  const credentials = {
    getCredential: async () => value,
    setCredential: async (id, field, next) => {
      assert.deepEqual([id, field], ['ali', 'refreshtoken']);
      value = next;
    }
  };
  const requests = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    const { hostname, pathname } = new URL(url);
    const body = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : JSON.parse(options.body);
    requests.push({ hostname, pathname, body, headers: options.headers, redirect: options.redirect });
    if (pathname === '/v2/share_link/get_share_token') return Response.json({ share_token: 'fixture-share' });
    const data = await handler(pathname, body, options.headers);
    return data instanceof Response ? data : Response.json(data);
  });
  return { pan: new AliPan({ credentials }), requests, credentials };
}

const url = 'https://www.alipan.com/s/Example/folder/season';
const ep = { shareId: 'Example', fileId: 'f1', playToken: { parent: 'season', marker: '', pwd: 'a1B2' } };
const video = { file_id: 'f1', name: '01.mkv', size: 1000, type: 'file' };

const qrData = data => ({ content: { data } });
const qrReady = qrData({ t: 123, ck: 'qr-key', codeContent: 'https://example.invalid/qr' });
const qrConfirmed = qrData({ qrCodeStatus: 'CONFIRMED', bizExt: Buffer.from(JSON.stringify({
  pds_login_result: { refreshToken: 'from-qr' }
})).toString('base64') });
async function tasksFor(pan) {
  return new Map([['id', { provider: 'ali', ...await pan.startQr() }]]);
}

test('扫码确认只换取一次令牌，定时轮换、重启恢复与清除账号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const tokens = [];
  const { pan, credentials, requests } = fixture(t, (path, body) => {
    if (path.endsWith('/generate.do')) return qrReady;
    if (path.endsWith('/query.do')) return qrConfirmed;
    tokens.push(body.refresh_token);
    return { access_token: 'private', refresh_token: 'next-' + tokens.length, expires_in: 3600, default_drive_id: 'drive' };
  }, 'previous');
  const tasks = await tasksFor(pan);
  const pair = await Promise.all([pan.pollQr('id', tasks), pan.pollQr('id', tasks)]);
  assert(pair.every(result => result.status === 'success'));
  assert.equal(tasks.size, 0);
  assert.equal(await pan.credential(), 'next-1');
  assert.deepEqual(tokens, ['from-qr']);
  assert(requests.every(r => r.redirect === 'error'));
  assert.equal(requests[0].hostname, 'passport.aliyundrive.com');
  assert.equal(requests[2].hostname, 'auth.aliyundrive.com');
  t.mock.timers.tick(3480000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(tokens, ['from-qr', 'next-1']);
  assert.equal(await pan.credential(), 'next-2');
  clearTimeout(pan.refreshTimer);
  const restarted = new AliPan({ credentials });
  assert.equal((await restarted.status()).login, true);
  assert.equal(await restarted.credential(), 'next-3');
  await restarted.setCredential('');
  t.mock.timers.tick(3600000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await restarted.credential(), '');
  assert.deepEqual(tokens, ['from-qr', 'next-1', 'next-2']);
});

test('取消、过期和异常扫码回包不会替换旧凭据或回显登录内容', async t => {
  let reply;
  const { pan } = fixture(t, path => path.endsWith('/generate.do') ? qrReady : qrData(reply), 'existing');
  for (const [qrCodeStatus, status] of [['CANCELED', 'error'], ['EXPIRED', 'expired'], ['CONFIRMED', 'error']]) {
    reply = { qrCodeStatus, bizExt: 'invalid-login-content' };
    const tasks = await tasksFor(pan);
    const result = await pan.pollQr('id', tasks);
    assert.equal(result.status, status);
    assert.equal(tasks.size, 0);
    assert.doesNotMatch(JSON.stringify(result), /invalid-login-content|existing/);
    assert.equal(await pan.credential(), 'existing');
  }
});

test('扫码换取 Token 期间关闭弹窗或清除账号，迟到的结果不落盘', async t => {
  let started, finish;
  const { pan } = fixture(t, path => {
    if (path.endsWith('/generate.do')) return qrReady;
    if (path.endsWith('/query.do')) return qrConfirmed;
    started.resolve();
    return finish.promise;
  }, 'existing');
  for (const action of ['cancel', 'replace', 'clear']) {
    started = Promise.withResolvers();
    finish = Promise.withResolvers();
    const tasks = await tasksFor(pan);
    const result = pan.pollQr('id', tasks);
    await started.promise;
    if (action === 'cancel') tasks.delete('id');
    if (action === 'replace') await pan.startQr();
    if (action === 'clear') await pan.setCredential('');
    finish.resolve({ access_token: 'test', default_drive_id: 'drive', refresh_token: 'late' });
    assert.equal((await result).status, 'expired');
    assert.equal(await pan.credential(), action === 'clear' ? '' : 'existing');
  }
});

test('令牌提前失效时重新获取一次，刷新凭据失效时明确提示扫码', async t => {
  let count = 0;
  const { pan } = fixture(t, () => {
    if (++count > 2) return Response.json({ code: 'RefreshTokenInvalid' }, { status: 401 });
    return { access_token: 'access-' + count, refresh_token: 'refresh-' + count, default_drive_id: 'drive' };
  }, 'initial');
  const auth = [];
  pan.playAccount = async account => {
    auth.push(account.headers.Authorization);
    if (auth.length === 1) throw Object.assign(Error('expired'), { code: 'ALI_AUTH' });
    return { url: 'https://video.invalid/ok' };
  };
  await pan.resolvePlay({ ...ep, mode: 'original' });
  assert.deepEqual(auth, ['Bearer access-1', 'Bearer access-2']);
  pan.session.until = 0;
  assert.match((await pan.status()).state, /重新扫码/);
  assert.equal((await pan.status()).login, false);
  assert.equal(count, 3);
  await pan.setCredential('');
});

test('阿里分享新旧域名、子文件夹、提取码与域名边界', () => {
  assert.deepEqual(parseShare(url + '（访问码：Ab12）'), { share_id: 'Example', parent_file_id: 'season', share_pwd: 'Ab12' });
  assert.equal(parseShare('https://aliyundrive.com/s/id?a=1&amp;pwd=Test 提取码：abcd').share_pwd, 'Test');
  assert.equal(parseShare('https://www.alipan.com/s/id#share_pwd=12aa').share_pwd, '12aa');
  assert.equal(withPassword(url + '?from=search', 'ab12'), url + '?from=search&pwd=ab12');
  assert.equal(withPassword(url + '?pwd=ab12', 'other'), url + '?pwd=ab12');
  for (const invalid of ['https://alipan.com.example/s/id', 'https://alipan.com@elsewhere.test/s/id',
    'https://example.test/?link=https://alipan.com/s/id', 'https://www.alipan.com/drive']) assert.equal(parseShare(invalid), null);
});

test('阿里分享跨页遍历、去重、自然排序，过滤非视频和重复目录', async t => {
  const { pan, requests } = fixture(t, (_, body) => {
    if (body.parent_file_id === 'season') return { items: [{ file_id: 'sub', name: '剧集', type: 'folder' }] };
    if (!body.marker) return { items: [video, { ...video, file_id: '10', name: '10.mp4' }], next_marker: 'next' };
    return { items: [video, { ...video, file_id: '2', name: '2.mov' }, { ...video, file_id: 'sub1', name: '1.srt' },
      { type: 'folder', name: '循环', file_id: 'season' }] };
  });
  const share = await pan.resolveShare(url);
  assert.equal(share.preview, true);
  assert.deepEqual(share.files.map(f => f.name), ['剧集/01.mkv', '剧集/2.mov', '剧集/10.mp4']);
  assert.equal(share.files[1].playToken.marker, 'next');
  assert.equal(requests.length, 4);
  assert(requests.every(r => !r.headers.Authorization && r.redirect === 'error'));
});

test('账号并发取流只刷新和转存一次，复用已存文件，媒体头不含账号', async t => {
  const { pan, requests, credentials } = fixture(t, (path, body) => {
    if (path === '/v2/account/token') return { refresh_token: 'rotated', access_token: 'secret', resource_drive_id: 'drive' };
    if (path.endsWith('/list_by_share')) return { items: [video] };
    if (path.endsWith('/file/list')) return { items: body.parent_file_id === 'season-folder' && saved
      ? [{ ...video, file_id: 'saved' }] : [] };
    if (path.endsWith('/createWithFolders')) return { type: 'folder', file_id: body.parent_file_id === 'root' ? 'tvbox' : 'season-folder' };
    if (path.endsWith('/batch')) {
      saved = true;
      return { responses: [{ status: 201, body: { file_id: 'saved' } }] };
    }
    if (path.endsWith('/get_download_url')) return { url: 'https://video.invalid/movie.mkv' };
    if (path.endsWith('/get_video_preview_play_info')) return { video_preview_play_info: { live_transcoding_task_list: [
      { template_id: 'UHD', preview_url: 'https://video.invalid/preview.m3u8' },
      { template_id: 'SD', url: 'https://video.invalid/sd.m3u8' },
      { template_id: 'HD', url: 'https://video.invalid/hd.m3u8' }
    ] } };
    throw Error('unexpected path');
  }, 'fixture-refresh');
  let saved = false;
  const play = mode => pan.resolvePlay({ ...ep, mode });
  const [original, speed] = await Promise.all([play('original'), play('speed')]);
  assert.equal(original.url, 'https://video.invalid/movie.mkv');
  assert.equal(speed.url, 'https://video.invalid/hd.m3u8');
  assert.deepEqual(original.headers, { Referer: 'https://www.alipan.com/' });
  assert.equal(await pan.credential(), 'rotated');
  assert.equal((await pan.status()).login, true);
  await play('original');
  assert.equal(requests.filter(r => r.hostname === 'auth.aliyundrive.com').length, 1);
  const copies = requests.filter(r => r.pathname.endsWith('/batch'));
  assert.equal(copies.length, 1);
  assert.equal(copies[0].headers['x-share-token'], 'fixture-share');
  assert.equal(copies[0].headers.Authorization, 'Bearer secret');
  assert.deepEqual(copies[0].body.requests[0].body, {
    share_id: 'Example', file_id: 'f1', to_drive_id: 'drive', to_parent_file_id: 'season-folder',
    auto_rename: false, overwrite: false
  });
  assert(requests.filter(r => r.pathname.includes('/get_download_url')).every(r => r.body.file_id === 'saved'));
  await credentials.setCredential('ali', 'refreshtoken', '');
  await assert.rejects(play('original'), /登录/);
});

test('分享已过期、空目录和重复分页给出明确错误，不回显上游敏感信息', async t => {
  const { pan } = fixture(t, (_, body) => {
    if (body.parent_file_id === 'empty') return { items: [] };
    if (body.parent_file_id === 'loop') return { items: [], next_marker: 'loop' };
    return Response.json({ code: 'NotFound.ShareLink', message: 'sensitive' }, { status: 404 });
  });
  await assert.rejects(pan.resolveShare(url), e => e.message.includes('已失效') && !e.message.includes('sensitive'));
  await assert.rejects(pan.resolveShare(url.replace('season', 'empty')), /不含视频/);
  await assert.rejects(pan.resolveShare(url.replace('season', 'loop')), /分页异常/);
});

test('外部订阅展开阿里分享，保留普通线路并识别推送选集', async () => {
  const { expandAliShares, aliEpisode } = require('../lib/ext-source-engine')._internal;
  const { decodePanShare, parseLines } = await import('../renderer/js/spider.js');
  const id = Buffer.from(JSON.stringify({ providerId: 'ali', ...ep })).toString('base64');
  const detail = { list: [{ vod_play_pan: url, vod_play_from: '普通$$$阿里', vod_play_url: '第一集$normal$$$网盘$' + url }] };
  const result = await expandAliShares(detail, async (site, action, body) => {
    assert.deepEqual([site._alias, action, body.id], ['push', 'detail', [url]]);
    return { list: [{ vod_play_from: '阿里云盘原画', vod_play_url: '第一集$' + id }] };
  });
  const lines = parseLines(result.list[0]);
  assert.deepEqual(lines.map(l => l.name), ['普通', '阿里云盘原画']);
  assert.equal(aliEpisode(lines[0].eps[0].id), false);
  assert.equal(aliEpisode(lines[1].eps[0].id), true);
  assert.deepEqual(decodePanShare(id), { provider: 'ali', url: 'https://www.alipan.com/s/Example' });
});
