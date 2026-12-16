const { test } = require('node:test');
const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

// 使用本机模拟字幕源和翻译接口，不依赖第三方服务或真实影片。
test('字幕匹配、跨集缓存和取消翻译', async t => {
  let requests = 0, translations = 0, aborted = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests++;
    if (url.pathname === '/translate') {
      translations++;
      if (url.searchParams.get('tl') === 'en') return res.end(JSON.stringify([[['Test Show']]]));
      res.on('close', () => { if (!res.writableEnded) aborted++; });
      return;
    }
    if (url.pathname === '/index.php') {
      const q = url.searchParams.get('search');
      if (q === '无结果') return res.end('empty');
      return res.end(['S01E01', 'S01E02', '2x03', 'S01E04', 'S01E05', 'S01E06', 'S01E07', 'S01E07.1080p'].map(tag => '<a href="subs/Test.Show.' + tag + '.html">Sample</a>').join(''));
    }
    if (url.pathname.endsWith('.html')) {
      const lang = url.pathname.includes('S01E04') ? 'en' : url.pathname.includes('S01E06') ? 'fr' : 'zh-CN';
      return res.end('<a href="' + url.pathname.replace('.html', '-' + lang + '.srt') + '">下载</a>');
    }
    if (url.pathname.endsWith('.srt')) {
      const foreign = /S01E05|S01E07-/.test(url.pathname);
      const msg = foreign ? 'Bonjour le monde' : url.pathname.includes('S01E02') ? '第二集' : '其他';
      return res.end('1\n00:00:01,5 --> 00:00:03,25\n' + msg + '\n');
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = 'http://127.0.0.1:' + server.address().port;
  process.env.SUBTITLECAT_BASE = site;
  process.env.GTX_BASE = site + '/translate';
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { resolveOnlineSubtitle, parseTitleAndEpisode, selectCandidate } = require('../lib/online-subtitle');
  const find = async (ep, options = {}) => {
    let blocks = [];
    await resolveOnlineSubtitle({ title: 'Test Show', ep, duration: 4, series: true, ...options }, b => blocks.push(...b));
    return blocks;
  };
  assert.equal((await find('第01集'))[0].text, '其他');
  const second = await find('第02集');
  assert.deepEqual(second, [{ ms: 1500, end: 3250, text: '第二集' }]);
  const fetched = requests;
  assert.deepEqual(await find('第02集'), second);
  assert.equal(requests, fetched);
  assert.equal(translations, 0);
  assert.equal((await find('Test.Show.S02E03.1080p.mkv')).length, 1);
  await assert.rejects(find('S01E04'), /匹配的中文字幕/);
  await assert.rejects(find('S01E05'), /内容与中文标记不匹配/);
  await assert.rejects(find('S01E06'), /匹配的中文字幕/);
  await assert.rejects(find('S01E06', { translate: true }), /匹配的英文字幕/);
  assert.equal((await find('S01E07'))[0].text, '其他');
  await assert.rejects(find('4K.mp4'), /未识别当前集号/);
  await assert.rejects(find('S01E02', { title: '其他剧' }), /匹配/);
  await assert.rejects(find('第02集', { duration: 1408 }), /时间轴/);
  assert.equal(translations, 0);
  await assert.rejects(find('Test.Show.S03E02.mkv'), /匹配/);
  const episode = parseTitleAndEpisode('第02集', '测试剧').episode;
  assert.equal(selectCandidate([{ slug: 'show.s01e02' }, { slug: 'show.s02e02' }], episode), null);
  assert.equal(parseTitleAndEpisode('Test.Show.[S01E02].1080p.mkv', '').episode.e, 2);
  assert.equal(parseTitleAndEpisode('【第3集】演示', '').episode.e, 3);
  assert.equal(selectCandidate([{ slug: 'show.s01e01' }, { slug: 'movie.2024' }], null).slug, 'movie.2024');
  const ctl = new AbortController();
  const task = resolveOnlineSubtitle({ title: 'Test Show', ep: 'S01E04', translate: true, duration: 4, signal: ctl.signal }, () => {});
  for (let i = 0; i < 100 && translations < 1; i++) await delay(10);
  assert.equal(translations, 1);
  ctl.abort();
  await assert.rejects(task, { name: 'AbortError' });
  for (let i = 0; i < 100 && !aborted; i++) await delay(10);
  assert.equal(aborted, 1);
});

test('带网盘包装的集名正确提取集号，避免用分辨率、文件大小或者目录搜索', () => {
  const { parseTitleAndEpisode, selectCandidate } = require('../lib/media/subtitle-match');
  const match = parseTitleAndEpisode('[558.6MB]04 4K.mp4【目录/1-100】', '斗破苍穹年番');
  assert.equal(match.ascii, '');
  assert.equal(match.cjk, '斗破苍穹年番');
  assert.equal(match.episode.e, 4);
  for (const [name, n] of [['[682.5MB]104 4K.mp4', 104], ['04.mp4', 4], ['第04话', 4], ['Test.Show.04.1080p', 4]]) {
    assert.equal(parseTitleAndEpisode(name, 'Test Show').episode.e, n);
  }
  for (const name of ['4K.mp4', '1080p.mkv', '[412MB]4K.mp4【合集/1-100】']) {
    const result = parseTitleAndEpisode(name, '测试剧');
    assert.equal(result.episode, null);
    assert.equal(result.ascii, '');
  }
  const good = { slug: 'subs/123/' + encodeURIComponent('斗破苍穹年番.S01E04.zh-CN') + '.html' };
  const wrong = [{ slug: 'subs/K.2020.html' }, { slug: 'subs/斗破苍穹.S01E04.html' }, { slug: 'subs/斗破苍穹年番.S01E40.html' }];
  assert.equal(selectCandidate(wrong, match.episode, '', match.cjk), null);
  assert.equal(selectCandidate([...wrong, good], match.episode, '', match.cjk), good);
  assert.equal(selectCandidate([good, { slug: '斗破苍穹年番.S02E04.html' }], match.episode, '', match.cjk), null);
  assert.equal(selectCandidate([{ slug: 'Film.2021.html' }], null, '2020', 'Film'), null);
});

test('不再恢复旧版在线字幕，手动加载的字幕和内嵌字幕记忆保持可用', async () => {
  const { rememberedSubtitle, matchesChineseTrack } = await import('../renderer/js/player/subtitle-formats.js');
  const wrong = { name: '在线 · 中文（机翻）', vtt: 'WEBVTT\n\n00:04:34.282 --> 00:04:36.151\nBonjour' };
  assert.equal(rememberedSubtitle(wrong), null);
  assert.equal(rememberedSubtitle({ ...wrong, name: '在线 · file-zh-CN.srt' }), null);
  assert(rememberedSubtitle({ ...wrong, name: '内嵌 · 简中' }));
  assert(rememberedSubtitle({ ...wrong, name: '我的字幕.ass' }));
  assert(rememberedSubtitle({ ...wrong, source: 'selected' }));
  assert(!matchesChineseTrack(wrong.vtt, 280));
  assert(!matchesChineseTrack('WEBVTT\n\n00:04:34.282 --> 01:24:39.437\n中文', 1408));
  assert(matchesChineseTrack('WEBVTT\n\n00:04:34.282 --> 00:23:26.151\n中文', 1408));
});

test('网盘字幕不把 01 当 010，也不接受其他目录或唯一但不匹配的字幕', () => {
  const { matchShareFile } = require('../lib/share-subtitle');
  const other = { name: '010.srt', dirFid: 'a' };
  const right = { name: '01.zh-CN.srt', dirFid: 'a' };
  assert.equal(matchShareFile([other], '01.mp4', 'a'), null);
  assert.equal(matchShareFile([right], '01.mp4', 'b'), null);
  assert.equal(matchShareFile([other, right], '[400MB]01.mp4', 'a'), right);
  assert.equal(matchShareFile([{ name: 'Other Movie.srt' }], 'Movie.mkv'), null);
  assert.equal(matchShareFile([{ name: '04.srt' }, { name: '04.srt' }], '04.mp4'), null);
});
