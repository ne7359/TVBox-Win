'use strict';
// 编译 macOS libmpv 宿主 TVBoxPlayerMac（仅 macOS CI / 本机 Mac 可跑，Linux 无 swiftc/mac SDK）
// 用法: node scripts/build-mac-host.cjs <arm64|x86_64>
// 前提: 已跑 scripts/download-iina-dylibs.cjs <同架构>，tools/mpv-mac/lib/libmpv.2.dylib 存在
// 产物: tools/mpv-mac/TVBoxPlayerMac（package.json extraResources 随包，运行时与 lib/ 同目录）
// 失败时打印 ::error:: 标记并以非零码退出；CI 里这一步 continue-on-error，
// 不阻断 1.8.1 打包（开关默认关，缺宿主不影响 Chromium 播放），但日志必须醒目。
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const arch = process.argv[2];
if (!['arm64', 'x86_64'].includes(arch)) {
  console.error('::error::QTM_MAC_HOST_FAILED arch 必须是 arm64 或 x86_64');
  process.exit(1);
}
const root = path.resolve(__dirname, '..');
const libDir = path.join(root, 'tools', 'mpv-mac', 'lib');
const output = path.join(root, 'tools', 'mpv-mac', 'TVBoxPlayerMac');

function summary(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n');
  }
}
function fail(message) {
  console.error('::error title=QTM mac mpv 宿主构建失败::QTM_MAC_HOST_FAILED ' + message);
  summary('❌ QTM_MAC_HOST_FAILED (' + arch + '): ' + message);
  process.exit(1);
}

if (process.platform !== 'darwin') fail('只能在 macOS 上编译，当前平台 ' + process.platform);
if (!fs.existsSync(path.join(libDir, 'libmpv.2.dylib'))) {
  fail('缺 tools/mpv-mac/lib/libmpv.2.dylib，先跑 download-iina-dylibs.cjs ' + arch);
}

const target = arch + '-apple-macosx11.0';
const args = [
  '-O',
  '-target', target,
  '-I', path.join(root, 'native-mac', 'mpv'),
  // 直接传带版本号的库文件路径链接：IINA 的库叫 libmpv.2.dylib，
  // 没有无版本号的 libmpv.dylib，写 -L lib -lmpv 链接器会报 library 'mpv' not found。
  // 产物里记录的是库自己的 install_name（@rpath/libmpv.2.dylib），
  // 与运行时 rpath @executable_path/lib 配合，打包后照常加载。
  path.join(libDir, 'libmpv.2.dylib'),
  // 消 OpenGL 过时警告（Cmpv.h 里也有 define，双保险），让真错误醒目
  '-Xcc', '-DGL_SILENCE_DEPRECATION=1',
  '-framework', 'OpenGL',
  '-framework', 'IOSurface',
  '-framework', 'CoreFoundation',
  // 运行时在 Resources/mpv-mac/TVBoxPlayerMac，dylibs 在同目录 lib/ 下
  '-Xlinker', '-rpath', '-Xlinker', '@executable_path/lib',
  '-o', output,
  path.join(root, 'native-mac', 'PlayerMac.swift'),
];
console.log('swiftc ' + args.join(' '));
try {
  execFileSync('swiftc', args, {stdio: 'inherit', cwd: root});
} catch (e) {
  fail('swiftc 退出码 ' + (e.status ?? '未知') + '，看上方 swiftc 报错第一行');
}
fs.chmodSync(output, 0o755);

// 校验产物：架构对不对、libmpv 引用是不是 @rpath（不是构建机绝对路径）
try {
  const fileOut = execFileSync('file', [output], {encoding: 'utf8'});
  console.log(fileOut.trim());
  const otoolOut = execFileSync('otool', ['-L', output], {encoding: 'utf8'});
  console.log(otoolOut.trim());
  if (!otoolOut.includes('@rpath/libmpv')) {
    fail('otool -L 里 libmpv 不是 @rpath 引用，打包后会找不到库');
  }
} catch (e) {
  if (e && e.message && e.message.includes('QTM_MAC_HOST')) throw e;
  fail('产物校验失败: ' + (e.message || e));
}
summary('✅ QTM_MAC_HOST_OK arch=' + arch + ' -> tools/mpv-mac/TVBoxPlayerMac');
