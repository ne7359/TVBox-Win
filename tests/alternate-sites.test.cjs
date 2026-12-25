'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const matching = import('../renderer/js/home/alternate.js');

const current = Object.freeze({ name: '📔厂长┃不卡', key: '厂长', type: 3, api: 'csp_NewCzGuard', _alias: 'libvio' });
const cms = (key, name, props = {}) => Object.freeze({
  key, name, api: 'https://' + key + '.example/provide/vod/', type: 1, ...props
});

test('厂长的同名 CMS 站保留原 key 和订阅归属，优先原名与普通线路', async () => {
  const { alternateSite, alternateSites } = await matching;
  const primary = cms('a', '厂长资源', { _extSrc: 'https://a.example/sub.json' });
  const film = cms('b', '🏭┃厂长┃影视', { type: '0' });
  const exact = cms('c', '厂长｜不卡');
  const second = cms('d', '厂长┃二号');
  const numbered = cms('e', '厂长 线路２');
  const tagged = cms('f', '[90ms|apple] 厂长资源（已修复）');
  const candidates = Object.freeze([second, primary, numbered, film, exact, tagged]);
  assert.deepEqual(alternateSites(current, candidates), [exact, primary, film, tagged, second, numbered]);
  assert.equal(alternateSite(current, [second, primary]), primary);
  assert.equal(alternateSite(second, [film]), film);
  const renamed = cms('duplicate_2', '', { _origKey: '厂长资源' });
  assert.equal(alternateSite(current, [renamed]), renamed);
});

test('不同名称、不可用站和脚本入口不能因相同 key 或后端而入选', async () => {
  const { alternateSite, alternateSites } = await matching;
  const rejected = [
    null, cms('a', '小厂长资源'), cms('b', '厂长音乐'), cms('c', '立播┃不卡', { _origKey: '厂长' }),
    cms('d', '厂长', { _alias: 'libvio' }), cms('e', '厂长', { _ok: false }),
    cms('f', '厂长', { type: 3, _ok: true }), cms('g', '厂长', { _engine: 'unsupported' }),
    cms('h', '厂长', { type: null }), cms('i', '厂长', { api: 'file:///list' }),
    cms('j', '厂长', { api: 'https://' }), cms('k', '厂长', { key: '' })
  ];
  assert.deepEqual(alternateSites(current, rejected), []);
  assert.equal(alternateSite({ name: '长' }, [cms('l', '长资源')]), null);
  assert.equal(alternateSite(null, rejected), null);
  assert.equal(alternateSite(current, null), null);
});

test('备用站与当前实际接口去重，保留不同路径、大小写和必要参数', async () => {
  const { endpointKey, alternateSites } = await matching;
  const primary = cms('a', '厂长资源');
  const duplicate = cms('b', '厂长┃二号', { api: 'HTTPS://A.EXAMPLE:443/provide/vod?ac=list&pg=1' });
  const different = cms('c', '厂长影视', { api: 'https://a.example/provide/VOD' });
  const other = cms('d', '厂长影视', { api: 'https://a.example/provide/vod?source=2' });
  const mapped = { ...current, _extCmsBase: 'https://a.example/provide/vod/#top' };
  assert.equal(endpointKey(current), '');
  assert.equal(endpointKey(primary), endpointKey(duplicate));
  assert.equal(endpointKey(primary), endpointKey(mapped));
  assert.deepEqual(alternateSites(current, [duplicate, primary, different, other]), [primary, different, other]);
  assert.deepEqual(alternateSites(mapped, [duplicate, primary, different, other]), [different, other]);
});
