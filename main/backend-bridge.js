/**
 * TVBox Win — 后端引擎桥
 * 以纯 Node 子进程承载原 index.js 后端 bundle（CatVodSpiderios，零 npm 依赖），
 * 崩溃自动重启（指数退避 + 快速连续崩溃熔断）；stdout/stderr 管道到
 * logs/backend.log（5MB 轮转，保留 1 份历史；打包后无控制台也能看引擎日志）。
 */
const childProcess = require('child_process');
const path = require('path');
const fs = require('fs');
const { attachBackendLog } = require('./diagnostics');
const logger = require('./logger');

const transport = require('../lib/transport');
const BACKEND_URL = transport.ENGINE;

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

let currentLog = null;

function preloadScript() {
  return path.join(__dirname, '..', 'lib', 'proxy-preload.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

function spawnBackend() {
  if (stopping) return;
  startCount++;
  const dataDir = opts.dataRoot;
  try { fs.mkdirSync(path.join(dataDir, 'vod_cache'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true }); } catch (e) {}

  const spawnedAt = Date.now();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    TVBOX_ENGINE_PIPE: transport.socketPath(transport.ENGINE),
    HOST: '127.0.0.1',
    NODE_PATH: dataDir
  };
  // ELECTRON_RUN_AS_NODE=1：打包后 process.execPath 是 electron.exe，
  // 加此变量使其以纯 Node 模式运行后端脚本（dev/prod 行为一致）。
  // --require 作为进程参数而非 NODE_OPTIONS 传递：NODE_OPTIONS 的解析器
  // 会吃掉路径里的反斜杠（实测 E:\Tools\... → E:Tools...，预载加载失败
  // 后端崩溃循环），spawn 的 argv 不经解析、含空格路径也安全
  const args = ['--require', preloadScript(), backendScript()];
  proc = childProcess.spawn(process.execPath, args, {
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env,
    windowsHide: true   // 防 GUI 父进程给控制台子进程分配可见窗口
  });

  console.log(`[BackendBridge] backend spawned (#${startCount}) transport=pipe`);

  currentLog = attachBackendLog(proc, (line, level) => {
    logger.writeLine('backend', level, line, { root: dataDir });
  });

  proc.on('exit', (code) => {
    const exitLog = code === 0 || stopping ? console.log : console.warn;
    exitLog(`[BackendBridge] backend exited code=${code} lived=${Math.round((Date.now() - spawnedAt) / 1000)}s restartIn=${backoffMs}ms`);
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
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (proc) {
    try { proc.kill(); } catch (e) {}
    proc = null;
  }
}

module.exports = { init, start, stop, BACKEND_URL };
