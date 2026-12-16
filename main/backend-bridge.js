/**
 * TVBox Win — 后端引擎桥
 * 以纯 Node 子进程承载原 index.js 后端 bundle（CatVodSpiderios，零 npm 依赖），
 * 崩溃自动重启（指数退避 + 快速连续崩溃熔断）；stdout/stderr 管道到
 * logs/backend.log（5MB 轮转，保留 1 份历史；打包后无控制台也能看引擎日志）。
 */
const childProcess = require('child_process');
const http = require('http');
const tls = require('tls');
const path = require('path');
const fs = require('fs');
const { attachBackendLog } = require('./diagnostics');

const transport = require('../lib/transport');
const BACKEND_URL = transport.ENGINE;

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

let proc = null;
let stopping = false;
let restartTimer = null;
let opts = { dataRoot: '.' };
let startCount = 0;
// 退避状态：2s 起、每次崩溃 ×2、上限 30s；稳定运行 60s 后归零。
// 连续快速崩溃 8 次进入熔断观察（30s 一次），避免每 2 秒永久 spawn 循环烧 CPU。
let backoffMs = 2000;
let rapidCrashes = 0;

function init(o) {
  opts = o || opts;
}

function backendScript() {
  // dev：backend/index.js；打包：main 位于 app.asar 内，而 backend 以
  // ELECTRON_RUN_AS_NODE 纯 Node 子进程运行——读不了 asar 虚拟路径，
  // electron-builder 已将 backend/** 解包到 app.asar.unpacked，换算真实路径
  return path.join(__dirname, '..', 'backend', 'pipe.cjs')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

let logStream = null;
let logRotateTimer = null;
let currentLog = null;
function logFileOf(dataDir) { return path.join(dataDir, 'logs', 'backend.log'); }
function ensureLogStream(dataDir) {
  if (logStream) return logStream;
  try {
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    logStream = fs.createWriteStream(logFileOf(dataDir), { flags: 'a' });
    const stream = logStream;
    stream.on('error', () => { if (logStream === stream) logStream = null; });
  } catch (e) { logStream = null; }
  return logStream;
}
// 日志逐行过滤后按需获取当前输出流，轮转时不再拆掉子进程管道。
function startLogRotation(dataDir) {
  if (logRotateTimer) return;
  logRotateTimer = setInterval(() => {
    const file = logFileOf(dataDir);
    try {
      if (!logStream || fs.statSync(file).size < LOG_ROTATE_BYTES) return;
      logStream.end();
      logStream = null;
      // 同目录改名，失败时保留原文件，下次继续尝试。
      fs.renameSync(file, file + '.1');
    } catch {}
  }, 60000);
  logRotateTimer.unref();
}

/**
 * 出网代理解析（async，每次 spawn 重探，结果仅本次使用）：
 *   1. 环境变量 TVBOX_OUTBOUND_PROXY（off/none/0 = 强制关闭）
 *   2. Windows 系统代理（ProxyEnable=1 时取 ProxyServer）
 *   3. 常见本机代理端口功能探测（对 drive.quark.cn:443 发 CONNECT，2xx 才认）
 * 部分 ISP/网络下网盘 API 直连 TLS 被掐断而本机代理是通的（实测
 * 2026-11-10 起 drive-pc.quark.cn 直连握手失败），后端 bundle 的 HTTP
 * 客户端不认 HTTP(S)_PROXY 环境变量，只能注入 proxy-preload 接管。
 */
function readSystemProxy() {
  return new Promise((resolve) => {
    childProcess.exec(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /v ProxyServer',
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
      (err, out) => {
        if (err) return resolve(null);
        try {
          const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
          const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
          if (enabled && m) {
            const addr = m[1].includes('=') ? m[1].split(';').map((s) => s.split('=')).find(([k]) => /^https?$/i.test(k || '')) : null;
            const hostPort = addr ? addr[1] : m[1];
            if (hostPort && /^\d+\.\d+\.\d+\.\d+:\d+$|^\[?[^\]]+\]?:\d+$/.test(hostPort)) return resolve(`http://${hostPort}`);
          }
        } catch (e) {}
        resolve(null);
      }
    );
  });
}

function testProxyViaConnect(proxyUrl, testHost, testPort, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(proxyUrl); } catch (e) { return resolve(false); }
    const req = http.request({
      host: u.hostname, port: Number(u.port) || 80, method: 'CONNECT',
      path: `${testHost}:${testPort}`, headers: { Host: `${testHost}:${testPort}` }
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
    req.once('connect', (res) => { req.destroy(); resolve(res.statusCode === 200); });
    req.once('error', () => resolve(false));
    req.end();
  });
}

/** 直连 TLS 握手可达性——必须真握手：本故障模式恰是 TCP 通、TLS 握手被重置 */
function testDirectTls(host, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    const sock = tls.connect({ host, port: 443, servername: host }, () => done(true));
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('error', () => done(false));
  });
}

const PROXY_PROBE_PORTS = ['7897', '7890', '7899', '10809', '7891'];
// 探测结果 5 分钟缓存：崩溃重启循环里每次重探最坏 ~14.5s（reg 3s +
// 6 端口各 3s），叠在退避上会拉长「本地服务未响应」窗口
let _proxyCache = { at: 0, val: undefined };
async function resolveOutboundProxy() {
  if (_proxyCache.val !== undefined && Date.now() - _proxyCache.at < 5 * 60e3) return _proxyCache.val;
  let result = null;
  const envSet = String(process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  if (/^(off|none|0)$/i.test(envSet)) {
    result = null;
  } else if (envSet) {
    result = envSet;
  } else {
    // 代理优先：网盘直连阻断是间歇性的（实测同一天内通断反复），只在
    // spawn 时探测一次直连会撞上「探测时通、播放时断」。只要本机有可用
    // 代理就一直走它（Clash 规则模式对网盘要么走可用节点要么其直连，
    // 两种都优于裸直连）；没有可用代理才裸直连。
    const testHost = 'drive-pc.quark.cn';
    const candidates = [];
    const sys = await readSystemProxy();
    if (sys) candidates.push(sys);
    for (const p of PROXY_PROBE_PORTS) candidates.push(`http://127.0.0.1:${p}`);
    for (const c of candidates) {
      if (await testProxyViaConnect(c, testHost, 443)) {
        console.log(`[BackendBridge] 出网代理: ${c}（网盘域名走此代理）`);
        result = c;
        break;
      }
    }
    if (!result && await testDirectTls(testHost)) console.log('[BackendBridge] 无可用本机代理，网盘域名直连');
  }
  _proxyCache = { at: Date.now(), val: result };
  return result;
}

let resolvedProxy;   // undefined=未解析 null=不用代理 string=代理地址
function preloadScript() {
  return path.join(__dirname, '..', 'lib', 'proxy-preload.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

// 站点域名别名：后端 bundle 烧死的轮换域名失效时透明改连活域名。
// 内置已知失效项；<dataRoot>/host-alias.json（{"旧域名":"新域名"}）可
// 增改——站点再换域名时改数据文件即可，无需重新打包
const BUILTIN_HOST_ALIAS = {
  // 玩偶哥哥(muou)轮换域名：供应商远程配置（墨迹图床假JPG）当前值——
  // 服务器 198.44.181.178 按 IP 过滤非家宽出口，需路由可直达时才可用
  '123.666291.xyz': '333.333291.xyz',
  // 666.666291.xyz（69.165.66.174）2026-12-03 实测整站换成「再见，我们
  // 跑路了」告别页——爬虫内置轮换还带着它，透明改连活服务器
  '666.666291.xyz': '333.333291.xyz'
};
// 真连旁路域名后缀：不走系统 DNS（Clash fake-ip → TUN 节点出境被站点
// 按 IP 拒），由预载 DoH 解析真实 IP 直连（配合 OS 静态路由走物理网卡）。
// 注意轮换交替更换二级域：123.666291 / 333.333291 / 666.666291 分属
// 666291.xyz 与 333291.xyz 两个注册域，都要列上
const BUILTIN_DIRECT_BYPASS = ['333291.xyz', '666291.xyz', 'muoua.top'];
function readHostAlias(dataDir) {
  const merged = { ...BUILTIN_HOST_ALIAS };
  try {
    const f = path.join(dataDir, 'host-alias.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const [k, v] of Object.entries(j || {})) {
        if (typeof k === 'string' && typeof v === 'string') merged[k.trim().toLowerCase()] = v.trim().toLowerCase();
      }
    }
  } catch (e) {}
  return Object.entries(merged).map(([o, n]) => `${o}=${n}`).join(',');
}
function readDirectBypass(dataDir) {
  const list = [...BUILTIN_DIRECT_BYPASS];
  try {
    const f = path.join(dataDir, 'direct-bypass.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(j)) for (const v of j) if (typeof v === 'string' && v.trim()) list.push(v.trim().toLowerCase());
    }
  } catch (e) {}
  return [...new Set(list)].join(',');
}

function spawnBackend() {
  if (stopping) return;
  startCount++;
  const dataDir = opts.dataRoot;
  try { fs.mkdirSync(path.join(dataDir, 'vod_cache'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true }); } catch (e) {}

  resolveOutboundProxy().then((proxy) => { resolvedProxy = proxy; doSpawn(); })
    .catch(() => { resolvedProxy = null; doSpawn(); });
}


function doSpawn() {
  if (stopping) return;   // 代理解析期间应用正在退出：不再拉起
  const dataDir = opts.dataRoot;
  const spawnedAt = Date.now();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    TVBOX_ENGINE_PIPE: transport.socketPath(transport.ENGINE),
    HOST: '127.0.0.1',
    NODE_PATH: dataDir
  };
  const hostAlias = readHostAlias(dataDir);
  if (hostAlias) env.TVBOX_HOST_ALIAS = hostAlias;
  const directBypass = readDirectBypass(dataDir);
  if (directBypass) env.TVBOX_DIRECT_BYPASS = directBypass;
  // 旁路域名解析用的具体主机样例（供后端预载解析真实 IP 加路由）
  env.TVBOX_DIRECT_HOSTS = '333.333291.xyz,666.666291.xyz,www.muoua.top';
  if (resolvedProxy) {
    env.TVBOX_OUTBOUND_PROXY = resolvedProxy;
    env.NO_PROXY = `${env.NO_PROXY ? env.NO_PROXY + ',' : ''}localhost,127.0.0.1,::1`;
  }
  // ELECTRON_RUN_AS_NODE=1：打包后 process.execPath 是 electron.exe，
  // 加此变量使其以纯 Node 模式运行后端脚本（dev/prod 行为一致）。
  // --require 作为进程参数而非 NODE_OPTIONS 传递：NODE_OPTIONS 的解析器
  // 会吃掉路径里的反斜杠（实测 E:\Tools\... → E:Tools...，预载加载失败
  // 后端崩溃循环），spawn 的 argv 不经解析、含空格路径也安全
  // 域名别名/真连旁路/代理相互独立：有任一项就要注入预载
  const needPreload = !!resolvedProxy || !!hostAlias || !!directBypass;
  const args = needPreload ? ['--require', preloadScript(), backendScript()] : [backendScript()];
  proc = childProcess.spawn(process.execPath, args, {
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env,
    windowsHide: true   // 防 GUI 父进程给控制台子进程分配可见窗口
  });

  console.log(`[BackendBridge] backend spawned (#${startCount}) transport=pipe`);

  currentLog = attachBackendLog(proc, line => {
    const stream = ensureLogStream(dataDir);
    if (stream && !stream.destroyed && !stream.writableEnded) stream.write(line);
  });
  startLogRotation(dataDir);

  proc.on('exit', (code) => {
    console.log(`[BackendBridge] backend exited code=${code} lived=${Math.round((Date.now() - spawnedAt) / 1000)}s restartIn=${backoffMs}ms`);
    proc = null;
    if (stopping) return;

    // 稳定运行 60s 后退避归零；快速连续崩溃则指数递增
    if (Date.now() - spawnedAt > 60e3) {
      backoffMs = 2000;
      rapidCrashes = 0;
    } else {
      rapidCrashes++;
      backoffMs = Math.min(backoffMs * 2, 30e3);
    }
    let delay = backoffMs;
    if (rapidCrashes >= 8) {
      // 熔断观察期：大概率是端口被残留进程占用或环境异常，降频到 30s 重试
      delay = 30e3;
      if (rapidCrashes === 8) console.error(`[BackendBridge] 连续快速崩溃 ${rapidCrashes} 次，进入 30s 熔断观察（可运行「停止.bat」清理残留进程）`);
    }
    restartTimer = setTimeout(spawnBackend, delay);
  });
  proc.on('error', (err) => {
    console.error('[BackendBridge] spawn error:', err.message);
  });
}

function start() {
  stopping = false;
  spawnBackend();
}

function stop() {
  stopping = true;
  currentLog?.flush();
  clearInterval(logRotateTimer);
  logRotateTimer = null;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (proc) {
    try { proc.kill(); } catch (e) {}
    proc = null;
  }
}

let _proxyInfoCache = { at: 0, val: null };
function getProxyInfo(dataDir) {
  // 网关主进程激活 proxy-preload 所需的完整配置（嗅探/提取出网与解析同出口）。
  // 30s 备忘：media_tracks 每集都会来取——host-alias/direct-bypass 是两次
  // existsSync+readFileSync 的同步读盘，挂在每集请求热路径上纯浪费
  if (_proxyInfoCache.val && Date.now() - _proxyInfoCache.at < 30000) return _proxyInfoCache.val;
  const val = {
    proxy: resolvedProxy || '',
    alias: readHostAlias(opts.dataRoot || dataDir || '.'),
    bypass: readDirectBypass(opts.dataRoot || dataDir || '.'),
    directHosts: '333.333291.xyz,666.666291.xyz,www.muoua.top'
  };
  _proxyInfoCache = { at: Date.now(), val };
  return val;
}

module.exports = { init, start, stop, getProxyInfo, BACKEND_URL };
