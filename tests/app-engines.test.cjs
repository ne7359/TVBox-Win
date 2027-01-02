'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isAppDramaExt, appqiExtInfo, bridgeSiteInfo, isEncryptedAppGetExt, _appEngines } = require('../lib/sources/adapters');
const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
const site = (name, api, ext) => ({ name, api, type: 3, ext });

test('1.8.8 AppDrama/AppQi 路由与 ext 谓词', () => {
  const dramaExt = { publicKey: 'A'.repeat(160), dataKey: 'k'.repeat(16), dataIv: 'i'.repeat(16), site: 'https://example.com/app.txt' };
  assert.equal(isAppDramaExt(dramaExt), true);
  assert.equal(resolveSiteEngine(site('行动┃APP', 'csp_AppDrama2', dramaExt)).engine, 'appdrama');
  assert.equal(resolveSiteEngine(site('华谊', 'csp_AppDrama', dramaExt)).engine, 'appdrama');
  assert.equal(isAppDramaExt({ dataKey: 'k'.repeat(16) }), false);
  assert.ok(appqiExtInfo('https://example.com/list.txt|' + 'k'.repeat(16)));
  assert.equal(resolveSiteEngine(site('肥猫┃APP', 'csp_AppQi', 'https://example.com/list.txt|' + 'k'.repeat(16))).engine, 'appqi');
  assert.equal(appqiExtInfo('encrypted-blob-without-key'), null);
});

test('1.8.8 AppGet 加密 ext 明确不支持，dataKey 走 appqi', () => {
  const enc = 'AUzH3yIWvgQkyhQw17uONTsfuN8PupZ/LJdr5C31Y/CWlzSNmarYI5kaJYN5c0p6+Oq0tXuTutQo9MHHytxulL5kmapDuAK5+2NTlpsUgBnr0tOamm69Fwb+jFDQ7VW46qf5EFY+Ea3PHzkpfeObKPM=';
  assert.equal(isEncryptedAppGetExt(enc), true);
  assert.equal(resolveSiteEngine(site('曼波┆动漫', 'csp_AppGet', enc)).ok, false);
  const dk = resolveSiteEngine(site('茉莉', 'csp_AppGet', { site: 'https://example.com/9.txt', dataKey: 'k'.repeat(16), dataIv: 'k'.repeat(16) }));
  assert.equal(dk.engine, 'appqi');
});

test('1.8.8 bridge 站名映射与未映射保持带锁', () => {
  assert.equal(bridgeSiteInfo(site('云岫┃APP', 'csp_NiuLai', 'encrypted')).site, 'yunxiu');
  assert.equal(bridgeSiteInfo(site('摆烂┃APP', 'csp_App88', 'encrypted')).site, 'bl');
  assert.equal(bridgeSiteInfo(site('疏影┃APP', 'csp_AppUn', 'encrypted')).playname, 'sy');
  assert.equal(bridgeSiteInfo(site('拼图┃APP', 'csp_NiuLai', 'encrypted')), null);
  assert.equal(resolveSiteEngine(site('云岫┃APP', 'csp_NiuLai', 'encrypted')).engine, 'bridge');
  assert.equal(resolveSiteEngine(site('拼图┃APP', 'csp_NiuLai', 'encrypted')).ok, false);
  assert.equal(resolveSiteEngine(site('马猴┃APP', 'csp_App3Q', { host: 'https://example.com' })).engine, 'bridge');
});

test('1.8.8 bridge 代发请求安全校验', async () => {
  const v = _appEngines.bridgeValidateTarget;
  await assert.rejects(v('http://127.0.0.1/admin'));
  await assert.rejects(v('http://192.168.1.1/'));
  await assert.rejects(v('https://cdn.example.com/movie.m3u8'));
  await assert.rejects(v('ftp://example.com/'));
  await v('https://example.com/api');
});

test('1.8.8 组C映射：网盘/片单/语料/类别', () => {
  for (const cls of ['PanAli', 'PanQuark', 'PanUC', 'PanBaidu', 'PanXunlei', 'PanGuangya', 'PanTianyi', 'Pan123']) {
    const r = resolveSiteEngine(site('网盘', 'csp_' + cls, {}));
    assert.equal(r.ok, true, cls); assert.equal(r.alias, 'mypan', cls);
  }
  assert.equal(resolveSiteEngine(site('🌕️┆片单┆精选', 'csp_PianDan', {})).alias, 'douban');
  assert.equal(resolveSiteEngine(site('茉莉 • 4K', 'csp_HDmoli', { site: ['https://www.hdmoli.me'] })).engine, 'drpy');
  assert.equal(resolveSiteEngine(site('🎼KTV┃音乐🎼', 'csp_MusicAiIKtvGuard', {})).engine, 'drpy');
  assert.equal(resolveSiteEngine(site('🚑┃急救┃教学', 'csp_FirstAid', {})).ok, false);
});
