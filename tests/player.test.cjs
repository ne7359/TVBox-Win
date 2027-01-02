const test = require('node:test');
const assert = require('node:assert/strict');

test('QTM 播放条保留片头尾与底部置顶/信息/剧集，无定位当前与上游播放控制按钮', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync(require('node:path').join(__dirname, '../renderer/player.html'), 'utf8');
  for (const id of ['btnSkip', 'btnPin', 'btnInfo', 'btnPanel']) assert(html.includes(`id="${id}"`), id);
  assert(!html.includes('btnLocate') && !html.includes('btnControls') && !html.includes('btnSkipSegments'));
  assert(html.indexOf('id="btnPin"') < html.indexOf('id="btnRotate"'));
  assert(html.includes('>信息</button>'));
});

test('迷你进度条 B 键开关与设置开关联动（M 为静音不占用）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const player = fs.readFileSync(path.join(__dirname, '../renderer/js/player.js'), 'utf8');
  const prefs = fs.readFileSync(path.join(__dirname, '../renderer/js/settings/preferences.js'), 'utf8');
  // B 键分发到 toggleMiniProgress，M 仍为静音
  assert(player.includes("case 'b': case 'B': toggleMiniProgress(); break;"));
  assert(player.includes("case 'm': case 'M': setVolume("));
  // 切换写回同一设置项并持久化、即时生效、OSD 提示
  assert(player.includes('show.miniProgress = on;'));
  assert(player.includes('store.saveSettings({ playerUiShow: show })'));
  assert(player.includes('迷你进度条 已开启') && player.includes('迷你进度条 已关闭'));
  // 设置中心标签标注快捷键
  assert(prefs.includes('迷你进度条（控制条隐藏时，快捷键 B）'));
});

test('播放上下文往返保留中文和长剧集列表，兼容旧窗口的双参数链接', async () => {
  const { encodePayload, readPayload } = await import('../renderer/js/player-context.js');
  const item = { mode: 'detail', vodId: 'abc?name=中文&v=1', vodName: '第 1 集 🎬', lines: ['剧集'.repeat(12000)] };
  const encoded = encodeURIComponent(encodePayload(item));
  assert.deepEqual(readPayload('#p=' + encoded), item);
  assert.deepEqual(readPayload('#k=old&p=' + encoded), item);
  assert.equal(readPayload('#p=%'), null);
});

test('手动、自动及转码换线按集号匹配，缺集和多季歧义不能套用旧进度', async () => {
  const { matchEpisode } = await import('../renderer/js/player/playback-state.js');
  const line = (...names) => ({ eps: names.map(name => ({ name, id: name + '-id' })) });
  const original = line('01', '02', '03');
  assert.equal(matchEpisode(original, 1, line('第3集', '第1集', '第2集')), 2);
  assert.equal(matchEpisode(original, 1, line('EP02', 'EP01')), 0);
  assert.equal(matchEpisode(original, 1, line('第1集', '第3集')), -1);
  assert.equal(matchEpisode(original, 1, line('S01E02', 'S02E02')), -1);
  assert.equal(matchEpisode(line('S01E02'), 0, line('S02E02')), -1);
  assert.equal(matchEpisode(line('S02E02'), 0, line('第2季第2集', '第1季第2集')), 0);
  assert.equal(matchEpisode(line('蓝光'), 0, line('正片')), 0);
  assert.equal(matchEpisode(original, 0, line('第01集', '第01集')), -1);
  assert.equal(matchEpisode(original, 2, undefined), -1);
  const fourth = line('[13.1MB]4.mp4【【漫剧】合集/4K/第四季 (219集)】');
  assert.equal(matchEpisode(fourth, 0, line('004.mp4【合集/第三季】')), -1);
  assert.equal(matchEpisode(fourth, 0, line('004.mp4【合集/第二季】','004.mp4【合集/第4季】')), 1);
  assert.equal(matchEpisode(fourth, 0, line('S04E04')), 0);
});

test('轨道探测失败重试有上限，换集后不再应用旧结果', async t => {
  const { createTrackProbe } = await import('../renderer/js/player/track-probe.js');
  const pending = [];
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    assert.equal(ms, 60000);
    pending.push(fn);
  });
  const state = { gen: 1 };
  const applied = [], messages = [];
  let calls = 0, resolveLate;
  const probe = createTrackProbe({
    state,
    currentUrl: () => String(state.gen),
    request: async() => {
      calls++;
      if (calls === 1) throw Error('offline');
      if (calls <= 3) return { error: 'range failed' };
      if (calls === 4) return new Promise(resolve => { resolveLate = resolve; });
      return { container: 'mkv' };
    },
    apply: meta => applied.push(meta),
    notify: message => messages.push(message)
  });
  await probe.probe();
  while (pending.length && calls < 5) {
    pending.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 3);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /暂停/);
  probe.reset();
  const late = probe.probe();
  state.gen++;
  resolveLate({ container: 'mp4' });
  await late;
  assert.equal(applied.length, 0);
  await probe.probe();
  await probe.probe();
  assert.equal(calls, 5);
  assert.deepEqual(applied, [{ container: 'mkv' }, { container: 'mkv' }]);
});

test('分块字幕跨 UTF-8 字符、损坏行、末尾无换行和服务错误', async() => {
  const { subtitleEvents, fmtVttTime, toVTT } = await import('../renderer/js/player/subtitle-formats.js');
  const chunked = text => new ReadableStream({ start(c) {
    for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte));
    c.close();
  } });
  const collect = async text => {
    const events = [];
    for await (const event of subtitleEvents(chunked(text))) events.push(event);
    return events;
  };
  const block = { type: 'blocks', blocks: [{ ms: 500, text: '第一集' }] };
  const done = { type: 'done', name: '中文字幕' };
  assert.deepEqual(await collect([JSON.stringify(block), 'broken', '', JSON.stringify(done)].join('\r\n')), [block, done]);
  await assert.rejects(collect('{"type":"error","error":"解析失败"}'), /解析失败/);
  assert.equal(fmtVttTime(59.9999), '00:01:00.000');
  assert.match(toVTT('1\n00:00:01,000 --> 00:00:02,000\n测试'), /^WEBVTT[\s\S]+测试/);
});

test('只在明确要求登录时提示，区分站点账号、网盘账号、失效和空资源', async () => {
  const { loginPrompt, playbackFailure } = await import('../renderer/js/player/playback-state.js');
  const site = { siteName:'蜗牛|4K',siteKey:'nodejs_woniu4k' };
  const vod = {vod_name:'示例',loginRequired:true,loginProvider:'woniu4k'};
  const notice = loginPrompt({list:[vod]},site);
  assert.equal(notice.provider,'woniu4k');
  assert.match(notice.title,/登录蜗牛影视/);
  assert.match(notice.reason,/网盘链接/);
  assert.match(loginPrompt({list:[{...vod,loginRejected:true}]},site).title,/重新登录/);
  assert.equal(loginPrompt({list:[{...vod,vod_play_url:'正片$ready'}]},site),null);
  assert.equal(loginPrompt({list:[{vod_content:'需要登录'}]},site),null);
  for (const msg of ['暂无选集','网络超时','HTTP 403','分享已失效','页面有登录按钮']) {
    assert.equal(loginPrompt({msg},site),null);
  }
  const unknown = {siteName:'其他站点'};
  assert.equal(loginPrompt({msg:'请先登录后观看'},unknown).provider,undefined);
  assert.match(loginPrompt({code:401},unknown).title,/其他站点/);
  assert.equal(loginPrompt({error:'百度网盘登录已过期'},site,'play').provider,'baidu');
  assert.equal(playbackFailure('detail','需要登录后才能观看'),'login');
});

test('资源和账号问题与网络超时分类，失效的分享不触发转存刷新', async () => {
  const { playbackFailure } = await import('../renderer/js/player/playback-state.js');
  const classify = msg => playbackFailure('parse', msg);
  assert.equal(classify('还没有配置光鸭 Token，请先去配置中心登录光鸭'), 'login');
  assert.equal(classify('UC Cookie 已失效，请重新登录'), 'login');
  assert.equal(classify('请先在配置中心登录移动云盘'), 'login');
  assert.equal(classify('本月存储额度不足'), 'quota');
  assert.equal(classify('该分享链接无法转存解析（分享可能已失效、已被取消或不含视频文件）'), 'unavailable');
  assert.equal(classify('分享 stoken 已过期'), 'refresh');
  assert.equal(classify('加载配置源失败，连接/握手超时'), 'timeout');
  assert.equal(classify('Failed to fetch'), 'network');
});

test('详情超时放在 msg 中也会触发自动重试，有可播放选集时不误判', async () => {
  const { detailFailureNotice } = await import('../renderer/js/player/playback-state.js');
  assert.equal(detailFailureNotice({ list: [], msg: 'timeout of 15000ms exceeded' }), 'timeout of 15000ms exceeded');
  assert.equal(detailFailureNotice({ error: '加载超时' }), '加载超时');
  assert.equal(detailFailureNotice({ list: [], msg: '分享已失效' }), '');
  assert.equal(detailFailureNotice({ list: [{ vod_play_url: '正片$https://example.test/video' }], msg: 'ok' }), '');
});

test('过期直链优先按签名时限更新，只对外部源的本机端点强制解析', async () => {
  const { linkDeadline, freshSpiderUrl } = await import('../renderer/js/player/playback-state.js');
  const start = 1800000000000;
  const link = 'https://example.test/file?expires=1800000120&file=sample';
  assert.equal(linkDeadline(link, start), start + 60000);
  assert.equal(linkDeadline('http://example.test/video?deadline=1800000120000', start), start + 60000);
  assert.equal(linkDeadline('http://example.test/video?expire=60', start), start + 1800000);
  assert.equal(freshSpiderUrl(link), link);
  assert.equal(freshSpiderUrl('/api/spider/a/play'), '/api/spider/a/play');
  const src = 'https://example.test/feed?abc=123&def=456';
  const endpoint = freshSpiderUrl('/api/ext/spider/a/play?src=' + encodeURIComponent(src));
  const u = new URL(endpoint, 'http://localhost');
  assert.equal(u.searchParams.get('src'), src);
  assert.equal(u.searchParams.get('refresh'), '1');
  assert.equal(freshSpiderUrl(endpoint), endpoint);
});

test('原画复用解码只对支持视频编码的播放器开放', async () => {
  const { remuxFormat } = await import('../renderer/js/player/remux.js');
  assert.equal(remuxFormat('V_MPEG4/ISO/AVC', () => true).codec, 'avc');
  assert.equal(remuxFormat('V_MPEGH/ISO/HEVC', type => type.includes('hvc1.1')).codec, 'hevc');
  assert.equal(remuxFormat('V_MPEGH/ISO/HEVC', () => false), null);
  assert.equal(remuxFormat('V_AV1', () => true), null);
});
