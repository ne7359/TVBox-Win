'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cmsEngineCall } = require('../lib/sources/adapters');
const { shouldResolve } = require('../lib/sources/parse');

const cms = { isCms: true, siteKey: '厂长资源' };
const page = 'https://watch.example/share/123/e1';
const media = 'https://watch.example/play/123/e1/index.m3u8?quality=hd';
let initialCmsLine, adjacentLine, resolveEpisode, matchEpisode, parseLines;
test.before(async () => {
  ({ initialCmsLine, adjacentLine } = await import('../renderer/js/player/cms-lines.js'));
  ({ resolveEpisode, matchEpisode } = await import('../renderer/js/player/playback-state.js'));
  ({ parseLines } = await import('../renderer/js/spider.js'));
});

function pair() {
  return parseLines({
    vod_play_from: 'changzhang$$$changzhangm3u8',
    vod_play_url: '第01集$' + page + '#第02集$https://watch.example/share/123/e2$$$第01集$' +
      media + '#第02集$https://watch.example/play/123/e2/index.m3u8'
  });
}

test('CMS 首播选同名直链，保持原顺序、选集、请求头和网页回退', async () => {
  const lines = pair();
  const original = structuredClone(lines);
  const li = initialCmsLine(lines, cms);
  assert.equal(li, 1);
  assert.deepEqual(lines, original);
  const ep = lines[li].eps[0];
  const headers = {Referer:'https://watch.example/'};
  const play = await cmsEngineCall({api:'https://cms.example/provide/vod/',headers}, 'play', {
    id: ep.id, flag: lines[li].name
  });
  assert.deepEqual(play, {url:media, header:headers});
  assert(!shouldResolve(play.url));
  assert(shouldResolve(lines[0].eps[0].id));
  assert.equal(matchEpisode(lines[li], 0, lines[0]), 0);
  assert.equal(matchEpisode(lines[li], 1, lines[0]), 1);
});

test('旧历史仍按原线路和集数续播，直播、网盘和非 CMS 不做首播优选', () => {
  const lines = pair();
  const resume = {lineName:'changzhang',epName:'第02集',epId:'expired',currentTime:118};
  assert.deepEqual(resolveEpisode(lines, resume), {li:0,ei:1,seek:118});
  assert.deepEqual(resolveEpisode(lines, {lineIndex:1,epIndex:0,currentTime:33}), {li:1,ei:0,seek:33});
  for (const payload of [null, {}, {...cms,resume}, {...cms,live:true}, {...cms,siteKey:'push'}]) {
    assert.equal(initialCmsLine(lines,payload), 0);
  }
  for (const name of ['百度网盘','夸克','quark','UC','直播']) {
    const mixed = pair();
    mixed[0].name = name;
    mixed[1].name = name + 'm3u8';
    assert.equal(initialCmsLine(mixed,cms), 0);
  }
});

test('仅接受真实的 HTTP 页面与同名同序、集名唯一的 M3U8 线路', () => {
  for (const change of [
    a => { a.eps[0].id = media; },
    a => { a.eps[0].id = 'https://pan.quark.cn/share/demo'; },
    a => { a.eps[0].id = 'another-id'; },
    (_,b) => { b.name = 'otherm3u8'; },
    (_,b) => { b.eps[0].id = 'file:///index.m3u8'; },
    (_,b) => { b.eps[0].id = 'https://watch.example/play?dest=index.m3u8'; },
    (_,b) => { b.eps[0].id = 'https://other.example/play/123/e1/index.m3u8'; },
    (_,b) => { b.eps[0].id = 'https://watch.example/play/456/e1/index.m3u8'; },
    (_,b) => { b.eps[0].id = 'https://watch.example/play/123/e8/index.m3u8'; },
    (_,b) => { b.eps[1].id = 'https://watch.example/2.html'; },
    (_,b) => b.eps.reverse(),
    (_,b) => b.eps.pop(),
    (a,b) => { a.eps[1].name = b.eps[1].name = '第01集'; }
  ]) {
    const lines = pair();
    change(...lines);
    assert.equal(initialCmsLine(lines,cms), 0, String(change));
  }
});

test('剧集首尾不跨入同剧镜像，其他线路仍可前后跳转', () => {
  const lines = pair();
  assert.equal(adjacentLine(lines,0,1,cms), -1);
  assert.equal(adjacentLine(lines,1,-1,cms), -1);
  assert.equal(adjacentLine(lines,0,1,{}), 1);
  const more = [{name:'前篇'},...lines,{name:'后篇'}];
  assert.equal(adjacentLine(more,1,1,cms), 3);
  assert.equal(adjacentLine(more,2,-1,cms), 0);
  assert.equal(adjacentLine(more,2,1,cms), 3);
});
