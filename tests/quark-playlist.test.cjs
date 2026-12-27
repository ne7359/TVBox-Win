'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

// 用侧栏实际点击回调检查目录切换与剧集原下标，无需登录或访问网盘。
class Element extends EventTarget {
  nodeType = 1;
  children = [];
  dataset = {};
  style = {};
  classList = { add() {}, remove() {} };
  set innerHTML(value) { assert.equal(value, ''); this.replaceChildren(); }
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  setAttribute(key, value) { this[key] = value; }
  click() { this.dispatchEvent(new Event('click')); }
  scrollIntoView() { this.located = true; }
}

async function sidePanel(t, eps, epIndex = 0, providerId = 'quark') {
  const body = new Element();
  const chips = () => body.children.at(-1).children;
  const channel = global.BroadcastChannel;
  global.BroadcastChannel = class {};
  global.window = new EventTarget();
  global.document = {
    createElement: () => new Element(), createTextNode: text => text,
    querySelector: selector => {
      if (selector === '#sideBody') return body;
      if (selector === '#sideBody .ep-chip[data-current]') return chips().find(c => c.dataset.current);
      return new Element();
    }
  };
  t.after(() => { delete global.window; delete global.document; global.BroadcastChannel = channel; });
  const { initPlaylist } = await import('../renderer/js/player/playlist.js');
  const line = { name: '原画', eps: eps.map((name, fileId) => ({
    name, id: Buffer.from(JSON.stringify({ providerId, shareId: 'test', fileId })).toString('base64')
  })) };
  const S = { lines: [{ name: '极速' }, line], lineIndex: 1, epIndex };
  const snapshot = structuredClone(S);
  const clicks = [];
  initPlaylist({ S, work: {}, currentLine: () => line, currentEp: () => line.eps[S.epIndex],
    selectEp: (...args) => clicks.push(args) })();
  t.after(() => assert.deepEqual(S, snapshot));
  return { picker: body.children.find(c => c.id === 'epDirectory'), chips, clicks };
}

test('夸克按完整目录区分同季版本，切目录不播放，点击沿用原始下标（QTM 无定位当前按钮）', async t => {
  const root = '【剧集】示例合集（S1-S10）';
  const hd = root + '/示例合集（高清）1-10季 1080P版/示例合集：第四季';
  const uhd = root + '/示例合集 (2026) 1-10季 4K版/示例合集 第四季 (120集)';
  const names = [`[3.9MB]004.mp4【${hd}】`, `[13.1MB]4.mp4【${uhd}】`, `[4.1MB]005.mp4【${hd}】`];
  const { picker, chips, clicks } = await sidePanel(t, names, 1);
  assert.deepEqual(picker.children.map(c => c.children[0]), ['1080P · 第四季 · 2 集', '4K · 第四季 · 1 集']);
  assert.equal(picker.selectedIndex, 1);
  assert.equal(picker.title, uhd);
  assert.equal(chips().length, 1);
  assert.equal(chips()[0].title, names[1]);
  picker.selectedIndex = 0;
  picker.dispatchEvent(new Event('change'));
  assert.equal(picker.title, hd);
  assert.deepEqual(chips().map(c => c.children[0]), ['004.mp4', '005.mp4']);
  assert.deepEqual(clicks, []);
  chips()[1].click();
  assert.deepEqual(clicks, [[1, 2, 0]]);
  // QTM 已删「定位当前」按钮：打开面板时选择器自动停在当前集目录（上方已断言
  // selectedIndex=1 且只显示当前目录），切走后重开面板即回到当前目录。
});

test('相同清晰度和季号保留区分版本的子目录，根目录文件也可选', async t => {
  const { picker, chips } = await sidePanel(t, ['预告.mp4', '1.mp4【4K/国语/第一季】', '1.mp4【4K/粤语/第一季】']);
  assert.deepEqual(picker.children.map(c => c.children[0]), ['根目录 · 1 集', '4K / 国语 / 第一季 · 1 集', '4K / 粤语 / 第一季 · 1 集']);
  assert.equal(chips()[0].title, '预告.mp4');
});

for (const provider of ['quark', 'uc']) {
  test((provider === 'quark' ? '单目录夸克' : '其它网盘') + '仍显示全部原始集名', async t => {
    const names = ['[2MB]1.mp4【第一季】', provider === 'uc' ? '[3MB]2.mp4【第二季】' : '[3MB]2.mp4【第一季】'];
    const { picker, chips } = await sidePanel(t, names, 0, provider);
    assert.equal(picker, undefined);
    assert.deepEqual(chips().map(c => c.children[0]), names);
  });
}
