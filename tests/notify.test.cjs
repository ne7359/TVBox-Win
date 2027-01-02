'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

class Element {
  constructor(tag, text = '') {
    this.tag = tag;
    this.text = text;
    this.nodeType = tag === '#text' ? 3 : 1;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.isConnected = true;
    const classes = new Set();
    this.classList = {
      add: value => classes.add(value),
      remove: value => classes.delete(value),
      contains: value => classes.has(value)
    };
  }
  append(...items) { this.children.push(...items); }
  appendChild(item) { this.children.push(item); }
  setAttribute(key, value) { this.attrs[key] = value; }
  addEventListener() {}
  remove() { this.isConnected = false; }
}

test('Toast 只显示警告和错误，成功与普通信息仅写日志', async t => {
  const body = new Element('body');
  const events = [];
  global.document = {
    body,
    querySelector: () => null,
    createElement: tag => new Element(tag),
    createTextNode: text => new Element('#text', text)
  };
  global.window = { tvboxNative: { logEvent: entry => events.push(entry) } };
  const timeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (...args) => timeout(...args).unref());
  t.after(() => { delete global.document; delete global.window; });

  const { toast } = await import('../renderer/js/ui.js');
  toast('后台处理完成', 'ok', 100);
  toast('已切换线路', '', 100);
  assert.equal(body.children.length, 0);
  assert.deepEqual(events.map(event => event.level), ['info', 'info']);

  toast('需要检查线路', 'warn', 100);
  toast('加载失败', 'err', 100);
  assert.deepEqual(events.slice(2).map(event => event.level), ['warn', 'error']);
  const host = body.children.find(node => node.id === 'toastHost');
  assert.ok(host);
  assert.equal(host.children[0].className, 'toast warn');
  assert.equal(host.children[1].className, 'toast err');
});
