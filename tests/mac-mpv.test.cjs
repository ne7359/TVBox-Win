'use strict';
// macOS libmpv 宿主开关与 IOSurface 发送路径的单元测试。
// 真机部分（Swift 宿主、IOSurfaceLookup、Electron 导入）无法在此验证，
// 这里只锁住：宿主存在默认开、TVBOX_MAC_MPV=0 强制关/=1 强制开、
// 三处接线一致、mac 发送器用 bgra/ioSurface 且 retire 语义与 Windows 相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {macMpvEnabled, hostExecutable} = require('../main/mpv');
const {createMacSender} = require('../main/shared-texture');

test('mac mpv 宿主存在默认开，TVBOX_MAC_MPV=0 强制关、=1 强制开', () => {
  assert.equal(macMpvEnabled('darwin', {}, true), true);
  assert.equal(macMpvEnabled('darwin', {}, false), false);
  assert.equal(macMpvEnabled('darwin', {TVBOX_MAC_MPV: '0'}, true), false);
  assert.equal(macMpvEnabled('darwin', {TVBOX_MAC_MPV: '1'}, false), true);
  assert.equal(macMpvEnabled('win32', {TVBOX_MAC_MPV: '1'}, true), false);
  assert.equal(macMpvEnabled('linux', {}, true), false);
});

test('宿主路径：Windows 不变，mac 打包走 Resources、开发走 tools', () => {
  assert.ok(hostExecutable('win32', null).endsWith(path.join('tools', 'mpv', 'TVBoxPlayer.exe')));
  const dev = hostExecutable('darwin', '/nonexistent-resources');
  assert.ok(dev.endsWith(path.join('tools', 'mpv-mac', 'TVBoxPlayerMac')), dev);
});

test('开关三处接线一致：main 传参、preload 暴露条件、mpv.js 双保险', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'main', 'preload.js'), 'utf8');
  const mpv = fs.readFileSync(path.join(root, 'main', 'mpv.js'), 'utf8');
  assert.ok(main.includes("require('./mpv').macMpvEnabled()"));
  assert.ok(main.includes("'--tvbox-mac-mpv=1'"));
  assert.ok(preload.includes("process.argv.includes('--tvbox-mac-mpv=1')"));
  assert.ok(preload.includes("process.platform === 'darwin'"));
  assert.ok(mpv.includes("throw Error('mac mpv disabled')"));
});

test('mac 发送器以 bgra/ioSurface 导入，GPU 释放后才 retire', async () => {
  const events = [], imports = [];
  const wc = {mainFrame: {}, isDestroyed: () => false};
  const source = {
    import(id, fn) {
      const buffer = Buffer.alloc(8);
      buffer.writeBigUInt64LE(BigInt(id));
      try { return fn(buffer); } finally { events.push('surface-released'); }
    },
    close() { events.push('source-closed'); }
  };
  const sharedTexture = {
    importSharedTexture(opts) {
      imports.push(opts);
      return {release() { events.push('texture-released'); }};
    },
    async sendSharedTexture({frame}, id, serial) {
      assert.equal(frame, wc.mainFrame);
      assert.equal(id, 'mac-test');
      events.push('send-' + serial);
    }
  };
  const sender = createMacSender({
    wc, sharedTexture, pid: 1, id: 'mac-test', openSource: () => source,
    retire: n => events.push('retired-' + n), fail: () => events.push('failed')
  });
  await sender.send({serial: 1, handle: 4242, width: 1920, height: 1080});
  assert.equal(imports[0].textureInfo.pixelFormat, 'bgra');
  assert.equal(imports[0].textureInfo.handle.ioSurface.readBigUInt64LE(), 4242n);
  assert.deepEqual(imports[0].textureInfo.codedSize, {width: 1920, height: 1080});
  assert.deepEqual(events, ['surface-released', 'send-1', 'texture-released']);
  imports[0].allReferencesReleased();
  imports[0].allReferencesReleased();
  assert.deepEqual(events.slice(3), ['retired-1']);
  sender.close();
});

test('CI mac 步骤顺序正确且宿主失败不静默，package.json 随包带宿主', () => {
  const root = path.join(__dirname, '..');
  const yml = fs.readFileSync(path.join(root, '.github', 'workflows', 'build.yml'), 'utf8');
  for (const arch of ['arm64', 'x86_64']) {
    const download = yml.indexOf('download-iina-dylibs.cjs ' + arch);
    const build = yml.indexOf('build-mac-host.cjs ' + arch);
    assert.ok(download >= 0 && build > download, arch + ' 应先下载 dylibs 再编译宿主');
  }
  assert.ok(yml.includes('QTM_MAC_HOST_MISSING'));
  // IINA 库名带版本号 libmpv.2.dylib，没有 libmpv.dylib：
  // 构建脚本必须直接传库文件路径链接，不能写 -lmpv（ld: library 'mpv' not found）
  const buildScript = fs.readFileSync(path.join(root, 'scripts', 'build-mac-host.cjs'), 'utf8');
  assert.ok(!buildScript.includes("'-lmpv'"), '不能用 -lmpv 链接，库名是 libmpv.2.dylib');
  assert.ok(buildScript.includes("path.join(libDir, 'libmpv.2.dylib')"), '应直接传 libmpv.2.dylib 路径给 swiftc');
  // 真机实测 flip=1 画面上下颠倒，IOSurface 路径必须 flip=0
  const host = fs.readFileSync(path.join(root, 'native-mac', 'PlayerMac.swift'), 'utf8');
  assert.ok(host.includes('var flip: Int32 = 0'), 'mac IOSurface 渲染 flip 必须为 0，否则画面上下颠倒');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.build.mac.extraResources[0].filter.includes('TVBoxPlayerMac'));
  assert.ok(pkg.build.asarUnpack.some(x => x.includes('koffi-darwin-arm64')));
  assert.ok(pkg.build.asarUnpack.some(x => x.includes('koffi-darwin-x64')));
});
