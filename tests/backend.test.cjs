// 在独立进程的临时数据目录里验证实际打包引擎，不访问网盘或系统现有配置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { patchEngine } = require('../scripts/patch-engine.cjs');

test('每日转存补丁可重复应用，遇到未知引擎布局停止', () => {
  const entry = process.env.TVBOX_QA_ENTRY || path.resolve(__dirname, '../backend/index.js');
  const current = fs.readFileSync(entry, 'utf8');
  assert(patchEngine(current) === current, '引擎没有应用每日转存补丁');
  const original = 's.dailyTransfer.prepare(),s.get("/health",handler)';
  const patched = patchEngine(original);
  assert(!patched.includes('dailyTransfer.prepare'));
  assert.equal(patchEngine(patched), patched);
  assert.throws(() => patchEngine(original + original), /启动逻辑/);
  assert.throws(() => patchEngine('unknown'), /启动逻辑/);
});

async function checkEngine() {
  const assert = require('node:assert/strict');
  const http = require('node:http');
  const net = require('node:net');
  const { Script } = require('node:vm');
  const { setTimeout: delay } = require('node:timers/promises');
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = options?.host || options?.hostname || (typeof args[1] === 'string' ? args[1] : null);
    if (host && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
      setImmediate(() => this.destroy(Error('offline fixture')));
      return this;
    }
    return connect.apply(this, args);
  };
  let server;
  globalThis.catServerFactory = handler => {
    server = http.createServer(handler);
    return server;
  };
  const engine = require(process.env.TVBOX_QA_ENTRY);
  await engine.start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (route, options) => fetch(base + route, { signal: AbortSignal.timeout(5000), ...options });
  const send = (method, body) => ({ method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  try {
    const health = await (await request('/health')).json();
    assert(health.ok);
    const config = await (await request('/config')).json();
    assert(config.video.sites.length > 0);
    assert(!Object.hasOwn(config.video, 'danmuSearchUrl'));
    const status = await (await request('/website/api/status')).json();
    assert(!Object.hasOwn(status.data, 'autoDanmaku'));
    assert(Object.hasOwn(status.data, 'showTranscode') && Object.hasOwn(status.data, 'proxyMode'));
    // 与 settings/accounts.js 使用相同的请求体。仅在临时配置中验证本地字段操作，
    // 账号密码登录、短信和扫码使用独立的模拟界面测试，不请求网盘服务。
    const readFields = async () => (await (await request('/website/api/credentials')).json()).data;
    for (const [id, key] of [['pan115','cookie'], ['bili','cookie'], ['pan189','cookie'],
      ['guangya','token'], ['thunder','config'], ['new139','session']]) {
      const route = '/website/api/' + id + '/' + key;
      if (id !== 'new139') {
        const value = key === 'cookie' ? 'example=fixture' : '{"fixture":"sample"}';
        const saved = await request(route, send('PUT', { value }));
        assert.equal((await saved.json()).code, 0, route);
        assert.equal((await readFields())[id][key], value, route);
      }
      const clear = id === 'thunder' ? '/website/api/thunder' : route;
      const removed = await request(clear, { method: 'DELETE' });
      assert.equal((await removed.json()).code, 0, clear);
      assert(!(await readFields())[id]?.[key], clear);
    }
    const page = await (await request('/website')).text();
    assert(!/danmaku|danmu|弹幕/i.test(page));
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert(scripts.length);
    for (const [, code] of scripts) assert.doesNotThrow(() => new Script(code));
    for (const route of ['/danmu', '/danmu/auto', '/danmu/manual', '/danmu/auto-push', '/danmuput',
      '/danmusearch', '/danmusearch/api/search', '/danmusearch/api/history', '/danmusearch/api/episodes',
      '/website/api/settings/auto-danmaku']) {
      const res = await request(route, route.includes('settings') ? send('PUT', { enabled: true }) : {});
      assert.equal(res.status, 404, route);
      await res.text();
    }
    const id = base + '/fixture.mp4';
    for (const route of ['/spider/push/4/play', '/spider/push/play', '/spider/livetovod/3/play']) {
      const res = await request(route, send('POST', { id, flag: '播放' }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.url, id);
      assert.doesNotMatch(JSON.stringify(data), /danmaku|danmu/i);
    }
    // 旧版本在播放解析结束后延时 800ms 发起自动匹配。
    await delay(950);
    console.log('PASS engine routes and playback', config.video.sites.length);
  } finally {
    await engine.stop();
  }
}

test('内置引擎不再注册弹幕服务，配置、管理页与直链播放仍正常', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-backend-test-'));
  try {
    fs.writeFileSync(path.join(root, 'wexfnwconfig.json'), JSON.stringify({ settings: { autoDanmaku: true } }));
    const env = {
      ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', DEV_HTTP_PORT: '0',
      TVBOX_QA_ENTRY: process.env.TVBOX_QA_ENTRY || path.resolve(__dirname, '../backend/index.js'),
      APPDATA: root, LOCALAPPDATA: root, USERPROFILE: root
    };
    const result = spawnSync(process.execPath, ['-e', '(' + checkEngine.toString() + ')()'], {
      cwd: root, env, timeout: 20000, windowsHide: true, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr?.slice(-1200) || result.error?.message);
    assert.match(result.stdout, /PASS engine routes and playback/);
    assert.doesNotMatch(result.stdout + result.stderr, /\[DailyTransfer\]/i);
    assert.doesNotMatch(result.stdout, /messageToDart (getPlayInfo|danmuPush)|\[Danmaku\]/i);
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && /^tvbox-backend-test-[a-zA-Z0-9]{6}$/.test(path.basename(root))) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }
});
