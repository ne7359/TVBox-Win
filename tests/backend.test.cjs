// 在独立进程的临时数据目录里验证实际打包引擎，不访问网盘或系统现有配置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { patchEngine, patchBase } = require('../scripts/patch-engine.cjs');
const { isYueYueVerificationPlaylist, yueyueVerification } = require('../backend/site-access.cjs');

test('每日转存补丁可重复应用，遇到未知引擎布局停止', () => {
  const entry = process.env.TVBOX_QA_ENTRY || path.resolve(__dirname, '../backend/index.js');
  const current = fs.readFileSync(entry, 'utf8');
  assert(patchEngine(current) === current, '引擎没有应用每日转存补丁');
  const start = 's.dailyTransfer.prepare(),s.get("/health",handler)';
  const detail = 'm=OFt(c,n);if(!m.length)return d;';
  const original = start + ';' + detail;
  const patched = patchBase(original);
  assert(!patched.includes('dailyTransfer.prepare'));
  assert(patched.includes('site-access.cjs'));
  assert.equal(patchBase(patched), patched);
  assert.throws(() => patchEngine(patched), /阿里云盘/);
  assert.throws(() => patchEngine(current + 'Be0={quark:'), /阿里云盘/);
  assert.throws(() => patchEngine(current.replace('access.isYueYueVerificationPlaylist', 'unknown')), /悦悦验证/);
  assert.throws(() => patchEngine(current.replace('require("./quark-share.cjs")', 'unknown')), /夸克分享/);
  assert.throws(() => patchEngine(current.replace('createPlayLinks(this,t,n,s,lr)', 'unknown')), /夸克转存/);
  assert.throws(() => patchEngine(start), /蜗牛详情/);
  assert.throws(() => patchEngine(original + detail), /蜗牛详情/);
  assert.throws(() => patchEngine(original + original), /启动逻辑/);
  assert.throws(() => patchEngine('unknown'), /启动逻辑/);
});

test('悦悦只识别整张验证清单，正常短剧、混播和 URL 查询参数不误报', () => {
  const marker = '/vod/m3u8/1/2023/03/301159/xl01/';
  const check = (lines, base = 'http://video.example/episode/index3.m3u8') =>
    isYueYueVerificationPlaylist(['#EXTM3U', ...lines, '#EXT-X-ENDLIST'], base);
  assert.equal(yueyueVerification().code, 'YUEYUE_VERIFICATION_REQUIRED');
  assert(check(['#EXTINF:4.2,', marker+'output_000.ts?a=1', '', 'https://media.example'+marker+'output_001.ts']));
  assert(check(['output_000.ts'], 'https://media.example'+marker+'index2.m3u8'));
  assert(check([marker+'index2.m3u8?token=abc']));
  assert(!check(['#EXTINF:4.2,', 'output_000.ts', 'output_001.ts', 'output_002.ts']));
  assert(!check(['#'+marker+'output_000.ts']));
  assert(!check([marker+'output_000.ts', '/episode/part.ts']));
  assert(!check(['part.ts?next='+marker+'output_000.ts']));
  assert(!check(['http://[']));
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
    server = http.createServer((req,res) => {
      if (req.url === '/locked' || req.url === '/ordinary') {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        const locked = '<div class="pan-lock-box"><p class="pan-lock-desc">游客可浏览影片信息，登录后可查看完整网盘链接。</p></div>';
        return res.end('<h1>测试影片</h1><nav>登录</nav><div id="detailDescText">登录后可查看完整网盘链接</div>' +
          (req.url === '/locked' ? locked : ''));
      }
      if (req.url === '/muou-row' || req.url === '/muou-empty') {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        const row = req.url === '/muou-row'
          ? '<div class="module-row-title"><p>夸克链接 https://pan.quark.cn/s/Fixture123</p></div>' : '';
        return res.end('<div class="video-info-header"><h1 class="page-title">木偶测试片</h1></div>' + row);
      }
      handler(req,res);
    });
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
    // 用本机假清单测实际引擎的悦悦代理，验证提示不应包含分片地址或上游参数。
    const originalRequest = http.request;
    const fixture = http.createServer((req, res) => {
      const dir = req.url.startsWith('/locked/') ? '/vod/m3u8/1/2023/03/301159/xl01/' : '/episode/';
      res.end('#EXTM3U\r\n#EXTINF:4.2,\r\n' + dir + 'output_000.ts?fixture=private\r\n#EXT-X-ENDLIST\r\n');
    });
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    try {
      http.request = function(opts, ...args) {
        if (opts?.hostname === 'lt.ruxiangsuisu.cn') {
          opts = { ...opts, hostname: '127.0.0.1', port: fixture.address().port };
        }
        return originalRequest.call(this, opts, ...args);
      };
      const pack = value => Buffer.from(value).toString('base64url');
      const play = dir => request('/spider/wexYueYue/3/proxy/yueyue/m3u8?' + new URLSearchParams({
        domain: pack('http://video.example'), path: pack('/'+dir+'/index3.m3u8'), ck:'test', type:'wexfnw.m3u8'
      }));
      const blocked = await play('locked');
      assert.equal(blocked.status, 403);
      assert.equal(blocked.headers.get('X-TVBox-Playback-Error'), 'YUEYUE_VERIFICATION_REQUIRED');
      const notice = await blocked.json();
      assert.equal(notice.code, 'YUEYUE_VERIFICATION_REQUIRED');
      assert.doesNotMatch(JSON.stringify(notice), /private|output_000|http:/);
      const regular = await play('normal');
      assert.equal(regular.status, 200);
      assert.equal(regular.headers.get('X-TVBox-Playback-Error'), null);
      assert.match(await regular.text(), /\/proxy\/yueyue\/0\?/);
    } finally {
      http.request = originalRequest;
      fixture.closeAllConnections();
      fixture.close();
    }
    const detail = async page => (await (await request('/spider/woniu4k/3/detail',
      send('POST', {id:base+page}))).json()).list[0];
    const locked = await detail('/locked');
    assert.equal(locked.vod_name,'测试影片');
    assert.equal(locked.loginRequired,true);
    assert.equal(locked.loginProvider,'woniu4k');
    assert.equal(locked.loginRejected,false);
    assert.equal((await detail('/ordinary')).loginRequired,undefined);
    // 木偶新模板：分享链接在 .module-row-title 文本里；离线解析失败时
    // 必须带回真实原因与分享链接，而不是只剩无选集的影片信息
    const muouDetail = async page => (await (await request('/spider/muou/3/detail',
      send('POST', {id:base+page}))).json()).list[0];
    const muouRow = await muouDetail('/muou-row');
    assert.equal(muouRow.vod_name,'木偶测试片');
    assert.equal(muouRow.shareUrl,'https://pan.quark.cn/s/Fixture123');
    assert.match(muouRow.error,/解析选集失败/);
    const muouEmpty = await muouDetail('/muou-empty');
    assert.match(muouEmpty.error,/未找到网盘分享链接/);
    const config = await (await request('/config')).json();
    assert(config.video.sites.length > 0);
    assert(!Object.hasOwn(config.video, 'danmuSearchUrl'));
    const status = await (await request('/website/api/status')).json();
    assert(!Object.hasOwn(status.data, 'autoDanmaku'));
    assert(Object.hasOwn(status.data, 'showTranscode') && Object.hasOwn(status.data, 'proxyMode'));
    assert.equal(status.data.providerNames.ali, '阿里云盘');
    assert.equal(status.data.providers.ali.configured, false);
    assert(status.data.panPriority.split(',').includes('ali'));
    const originalFetch = global.fetch;
    const aliRoute = '/website/api/credential/ali/refreshtoken';
    const aliUrl = 'https://www.aliyundrive.com/s/Fixture/folder/season?pwd=aBc1';
    const push = async (action, id) => (await request('/spider/push/' + action, send('POST', { id }))).json();
    try {
      const qr = async (action, taskId) => (await request('/website/api/login/' + action,
        send('POST', { provider: 'ali', taskId }))).json();
      const qrStates = ['NEW', 'SCANED', 'CONFIRMED'];
      let exchanges = 0;
      global.fetch = async (url, options) => {
        if (url.startsWith('https://passport.aliyundrive.com/newlogin/qrcode/')) {
          assert.equal(options.body.get('appName'), 'aliyun_drive');
          if (url.endsWith('/generate.do')) return Response.json({ content: { data: {
            codeContent: 'https://example.invalid/qr', ck: 'fixture-ck', t: 123
          } } });
          assert.equal(options.body.get('ck'), 'fixture-ck');
          assert.equal(options.body.get('t'), '123');
          const data = { qrCodeStatus: qrStates.shift() };
          if (data.qrCodeStatus === 'CONFIRMED') data.bizExt = Buffer.from(JSON.stringify({
            pds_login_result: { refreshToken: 'fixture-qr' }
          })).toString('base64');
          return Response.json({ content: { data } });
        }
        if (url === 'https://auth.aliyundrive.com/v2/account/token') {
          const token = JSON.parse(options.body);
          assert.equal(token.grant_type, 'refresh_token');
          assert.equal(token.refresh_token, exchanges++ === 0 ? 'fixture-refresh' : 'fixture-qr');
          return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-rotated', default_drive_id: 'drive' });
        }
        if (!url.startsWith('https://api.aliyundrive.com/')) return originalFetch(url, options);
        const body = JSON.parse(options.body);
        assert.equal(body.share_id, 'Fixture');
        if (url.endsWith('/get_share_token')) {
          assert.equal(body.share_pwd, 'aBc1');
          return Response.json({ share_token: 'fixture-share' });
        }
        assert.equal(options.headers['x-share-token'], 'fixture-share');
        if (url.endsWith('/list_by_share')) {
          assert.equal(body.parent_file_id, 'season');
          return Response.json({ items: [{ file_id: 'ep1', type: 'file', name: 'E1.mp4' }] });
        }
        assert(url.endsWith('/get_video_preview_play_info_by_share'));
        assert.equal(body.file_id, 'ep1');
        return Response.json({ video_preview_play_info: { quick_video_list: [
          { template_id: 'HD', status: 'finished', preview_url: 'https://example.invalid/test.m3u8' }
        ] } });
      };
      const preview = (await push('detail', aliUrl)).list[0];
      assert.equal(preview.vod_play_from, '阿里云盘试看');
      const play = await push('play', preview.vod_play_url.split('$')[1]);
      assert.equal(play.format, 'm3u8');
      assert.equal(play.url, 'https://example.invalid/test.m3u8');
      assert.deepEqual(play.header, { Referer: 'https://www.alipan.com/' });
      assert.equal((await (await request(aliRoute, send('PUT', { value: 'fixture-refresh' }))).json()).code, 0);
      const configured = await (await request('/website/api/status')).json();
      assert.equal(configured.data.providers.ali.configured, true);
      const account = (await push('detail', aliUrl)).list[0];
      assert.equal(account.vod_play_from, '阿里云盘原画$$$阿里云盘极速');
      for (const [i, group] of account.vod_play_url.split('$$$').entries()) {
        const decoded = Buffer.from(group.split('$')[1], 'base64').toString();
        assert.doesNotMatch(decoded, /fixture-share|fixture-refresh/);
        assert.equal(JSON.parse(decoded).mode, ['original', 'speed'][i]);
      }
      assert.equal((await (await request(aliRoute, { method: 'DELETE' })).json()).code, 0);
      assert.equal((await (await request('/website/api/status')).json()).data.providers.ali.configured, false);
      const first = await qr('start');
      assert.match(first.qrImage, /^data:image\/png;base64,/);
      assert(!JSON.stringify(first).includes('fixture-ck'));
      assert.equal((await qr('cancel', first.taskId)).code, 0);
      assert.equal((await qr('poll', first.taskId)).status, 'expired');
      const next = await qr('start');
      for (const expected of ['waiting', 'scanned', 'success', 'expired']) {
        const result = await qr('poll', next.taskId);
        assert.equal(result.status, expected);
        assert.doesNotMatch(JSON.stringify(result), /fixture-|bizExt/);
      }
      const loggedIn = await (await request('/website/api/status')).json();
      assert.equal(loggedIn.data.providers.ali.login, true);
      assert.equal(exchanges, 2);
      assert.doesNotMatch(JSON.stringify(loggedIn), /fixture-(qr|access|rotated)/);
      assert.doesNotMatch(await (await request('/website/api/credentials')).text(), /fixture-(qr|access|rotated)/);
      await request(aliRoute, { method: 'DELETE' });
    } finally { global.fetch = originalFetch; }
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
