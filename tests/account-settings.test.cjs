const test = require('node:test');
const assert = require('node:assert/strict');

// 只模拟渲染层所需的 DOM 与 fetch，点击实际按钮，检查经过 settings/api.js 的请求。
class Element {
  constructor(tag, text = '') {
    this.tag = tag;
    this.text = text;
    this.nodeType = 1;
    this.value = '';
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.events = {};
    const classes = new Set();
    this.classList = { add: s => classes.add(s), remove: s => classes.delete(s), contains: s => classes.has(s) };
  }
  set innerHTML(value) { assert.equal(value, ''); this.children = []; }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(text) { this.text = text; }
  append(...items) { this.children.push(...items); }
  appendChild(item) { this.append(item); }
  setAttribute(key, value) { this[key] = value; }
  getAttribute(key) { return this[key]; }
  removeAttribute(key) { delete this[key]; }
  addEventListener(name, callback) { this.events[name] = callback; }
  click() { return this.events.click({ currentTarget: this }); }
  all(tag) { return this.children.flatMap(c => [c, ...c.all()]).filter(c => !tag || c.tag === tag); }
  button(text) {
    const buttons = this.all('button').filter(c => c.textContent === text);
    assert.equal(buttons.length, 1, text);
    return buttons[0];
  }
}

function fixture(t, respond) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Element('div'));
    return nodes.get(id);
  };
  global.document = {
    body: get('body'), querySelector: selector => selector ? get(selector) : null,
    createElement: tag => new Element(tag), createTextNode: text => new Element('text', text)
  };
  global.confirm = () => true;
  t.after(() => { delete global.document; delete global.confirm; });
  // toast 的延时销毁不需要实际等待。
  const timeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (...args) => timeout(...args).unref());
  const requests = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    const path = url.replace(/^\/website\/api/, '');
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    if (!['/status', '/credentials'].includes(path)) requests.push([opts.method, path, body]);
    return Response.json(respond(path, opts.method, body) || { code: 0 });
  });
  return { get, requests };
}

test('网盘逐字段保存与清除匹配引擎路由，账号成对提交，自动会话只读', async t => {
  const { get, requests } = fixture(t, (path, method) => {
    if (path === '/status') return { data: { providers: {} } };
    if (path === '/credentials') return { data: { new139: { session: 'mock' } } };
    if (path === '/pan189/account' && method === 'PUT') return { code: 0, sms: true };
    if (path === '/guangya/sms/send') return { code: 0, taskId: 'mock-task' };
    if (path === '/new139/sms/send') return { code: 0, loginHeaders: { fixture: 1 } };
  });
  const { refreshPans } = await import('../renderer/js/settings/accounts.js');
  await refreshPans();
  const open = name => {
    const card = get('#provGrid').children.find(c => c.all().some(child => child.text === name));
    assert.ok(card, name);
    card.click();
    return get('#provBody');
  };
  const fields = {
    '夸克网盘': ['/credential/quark/cookie'],
    'UC 网盘': ['/credential/uc/cookie', '/credential/uc/token', '/credential/uc/refreshtoken'],
    '百度网盘': ['/credential/baidu/cookie'],
    '阿里云盘': ['/credential/ali/refreshtoken'],
    '115 网盘': ['/pan115/cookie'],
    '123 分享社区': ['/credential/pan123ziyuan/cookie'],
    '天翼云盘': ['/pan189/cookie'],
    '光鸭网盘': ['/guangya/token'],
    '迅雷云盘': ['/thunder/config'],
    '蜗牛影视': ['/credential/woniu4k/account', '/credential/woniu4k/password', '/credential/woniu4k/cookie'],
    '哔哩哔哩': ['/bili/cookie']
  };
  for (const [name, paths] of Object.entries(fields)) {
    const body = open(name);
    const rows = body.children.filter(row => row.all('button').some(c => c.textContent === '保存'));
    assert.equal(rows.length, paths.length, name);
    for (const [index, path] of paths.entries()) {
      const row = rows[index], input = row.children[1];
      const value = '{"fixture":true}';
      input.value = value;
      await row.button('保存').click();
      await row.button('清除').click();
      assert.equal(input.value, '');
      assert.deepEqual(requests.splice(0), [
        ['PUT', path, { value }], ['DELETE', path === '/thunder/config' ? '/thunder' : path, undefined]
      ]);
    }
  }
  for (const [name, path, label] of [
    ['123 网盘', '/pan123/account', '清除账号和密码'],
    ['天翼云盘', '/pan189/account', '清除账号和 Cookie']
  ]) {
    const body = open(name);
    const [account, password, sms] = body.all('input');
    account.value = 'mock-user';
    await body.button('保存并登录').click();
    assert.equal(requests.length, 0);
    password.value = 'mock-password';
    await body.button('保存并登录').click();
    assert.deepEqual(requests.splice(0), [['PUT', path, { account: account.value, password: password.value }]]);
    if (name === '天翼云盘') {
      assert.ok(sms);
      assert.ok(get('#provOverlay').classList.contains('open'));
      sms.value = '000000';
      await body.button('验证短信').click();
      assert.deepEqual(requests.splice(0), [['POST', '/pan189/sms/login', { code: sms.value }]]);
    }
    await open(name).button(label).click();
    assert.deepEqual(requests.splice(0), [['DELETE', path, undefined]]);
  }
  const mobile = open('移动云盘');
  const [session] = mobile.all('textarea');
  assert.equal(session.readOnly, true);
  assert.equal(session.value, 'mock');
  assert.ok(!mobile.all('button').some(c => c.textContent === '保存' || c.textContent === '清除'));
  await mobile.button('清除会话').click();
  assert.equal(session.value, '');
  assert.deepEqual(requests.splice(0), [['DELETE', '/new139/session', undefined]]);

  const phone = 'mock-phone', code = '000000';
  for (const [name, send, login] of [
    ['光鸭网盘', ['/guangya/sms/send', { phone }], ['/guangya/sms/login', { taskId: 'mock-task', code }]],
    ['迅雷云盘', ['/thunder/sms/send', { mobile: phone }], ['/thunder/sms/login', { code }]],
    ['移动云盘', ['/new139/sms/send', { phone }], ['/new139/login', { phone, code, headers: { fixture: 1 } }]]
  ]) {
    const body = open(name);
    const [number, otp] = body.all('input');
    number.value = phone;
    await body.button('发送验证码').click();
    otp.value = code;
    await body.button('登录').click();
    assert.deepEqual(requests.splice(0), [['POST', ...send], ['POST', ...login]]);
  }
});

test('WebDAV 不回填掩码，未改时留用服务端配置，编辑后测试不覆盖已存配置', async t => {
  const Channel = global.BroadcastChannel;
  global.BroadcastChannel = EventTarget;
  global.window = { addEventListener() {} };
  t.after(() => { global.BroadcastChannel = Channel; delete global.window; });
  const saved = { server: 'https://dav.example.test', user: 'mock', configured: true, pass: '********' };
  let rejectSave = false;
  const { get, requests } = fixture(t, (path, method) => {
    if (path === '/backup/webdav' && method === 'GET') return { code: 0, data: saved };
    if (method === 'PUT' && rejectSave) return { code: 1, msg: 'mock failure' };
  });
  const { refreshWebdav } = await import('../renderer/js/settings/backup.js');
  const click = action => get('#btnWd' + action).click();
  await refreshWebdav();
  const server = get('#wdServer'), user = get('#wdUser'), pass = get('#wdPass');
  assert.equal(pass.value, '');
  assert.match(pass.placeholder, /已保存/);
  server.value += '/';
  await click('Save');
  await click('Test');
  assert.deepEqual(requests.splice(0), [
    ['GET', '/backup/webdav', undefined], ['POST', '/backup/webdav/test', {}]
  ]);
  user.value = 'other';
  await click('Save');
  await click('Test');
  user.value = saved.user;
  server.value = 'https://new.example.test';
  await click('Test');
  pass.value = saved.pass;
  await click('Save');
  await click('Test');
  assert.equal(requests.length, 0);
  const changes = { server: server.value, user: user.value, pass: 'mock-password' };
  pass.value = changes.pass;
  await click('Test');
  await click('Backup');
  await click('Restore');
  assert.deepEqual(requests.splice(0), [['POST', '/backup/webdav/test', changes]]);
  rejectSave = true;
  await click('Save');
  assert.equal(pass.value, changes.pass);
  pass.value = '';
  await click('Test');
  assert.deepEqual(requests.splice(0), [['PUT', '/backup/webdav', changes]]);
  rejectSave = false;
  pass.value = changes.pass;
  await click('Save');
  assert.equal(pass.value, '');
  await click('Save');
  await click('Backup');
  await click('Delete');
  await click('Test');
  assert.deepEqual(requests, [
    ['PUT', '/backup/webdav', changes], ['POST', '/backup/webdav/backup', {}],
    ['DELETE', '/backup/webdav', undefined]
  ]);
  assert.equal(server.value, '');
  assert.equal(user.value, '');
});
