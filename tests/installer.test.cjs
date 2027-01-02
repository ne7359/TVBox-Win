'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const cp=require('node:child_process');

function compiler() {
  const cache=path.join(process.env.LOCALAPPDATA || '', 'electron-builder','Cache','nsis-3.0.4.1');
  if(process.env.MAKENSIS) return process.env.MAKENSIS;
  if (!fs.existsSync(cache)) return;
  return fs.readdirSync(cache).map(n=>path.join(cache,n,'Bin','makensis.exe')).find(p=>fs.existsSync(p));
}

// 用真实 NSIS 执行安装前备份、安装后恢复和卸载备份宏。测试不注册应用、不调用任何已安装的卸载器。
// 把注册表换成临时 INI。模拟目录中放置标记文件。
test('安装保护：首次备份、重名避让、换目录恢复、卸载与重装', {skip:process.platform!=='win32'},t=>{
  const exe=compiler();
  if (!exe) return t.skip('本机未缓存 NSIS，可指定 MAKENSIS');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-nsis-'));
  t.after(()=>{
    if(path.dirname(root)===path.resolve(os.tmpdir()) && /^tvbox-nsis-[A-Za-z0-9]{6}$/.test(path.basename(root))) {
      fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
    }
  });
  // 测试使用 INI 模拟 Unicode 注册表。先写 UTF-16 BOM，避免系统代码页改变路径。
  fs.writeFileSync(path.join(root, 'test.ini'), '\uFEFF', 'utf16le');
  const text=fs.readFileSync(path.resolve(__dirname,'../build/installer.nsh'),'utf8')
    .replace(/WriteRegStr SHELL_CONTEXT/g,'WriteINIStr "$EXEDIR\\test.ini"')
    .replace(/ReadRegStr (\$\w+) (?:SHELL_CONTEXT|HKCU)/g,'ReadINIStr $1 "$EXEDIR\\test.ini"')
    .replace(/DeleteRegValue SHELL_CONTEXT/g,'DeleteINIStr "$EXEDIR\\test.ini"')
    .replace(/\$\{UAC_IsAdmin\}/g, '1 == 1');
  assert.doesNotMatch(text,/\b(?:ReadReg|WriteReg|DeleteReg)\w+/);
  fs.writeFileSync(path.join(root,'run.nsi'),[
    'Unicode true','!include LogicLib.nsh','Name "TVBox installer test"',
    'RequestExecutionLevel user','SilentInstall silent','OutFile "run.exe"',
    '!define INSTALL_REGISTRY_KEY "Test"','!define UNINSTALL_FILENAME "Uninstall test.exe"',
    '!define APP_EXECUTABLE_FILENAME "test.exe"',
    '!define BUILD_RESOURCES_DIR "'+path.resolve(__dirname,'../build')+'"','Var installMode',text,
    'Function .onInit',
    '  StrCpy $installMode "all"',
    '  StrCpy $INSTDIR "$EXEDIR\\new app"',
    '  WriteINIStr "$EXEDIR\\test.ini" "Test" "InstallLocation" "$EXEDIR\\old app"',
    'FunctionEnd',
    '!insertmacro customHeader',
    'Section "Test"',
    '  IfFileExists "$EXEDIR\\old app\\data\\*.*" 0 +2',
    '  Abort',
    '  !insertmacro customInstall',
    '  IfFileExists "$INSTDIR\\data\\marker" +2 0',
    '  Abort',
    '  !insertmacro customUnInstall',
    '  StrCpy $TvboxBackup ""',
    '  !insertmacro customInstall',
    'SectionEnd'
  ].join('\r\n'),'utf8');
  const options={cwd:root,windowsHide:true,timeout:15000};
  cp.execFileSync(exe,['/V2','/INPUTCHARSET','UTF8','run.nsi'],options);
  const old=path.join(root,'old app');
  const newDir=path.join(root,'new app');
  fs.mkdirSync(old);fs.mkdirSync(newDir);
  fs.writeFileSync(path.join(old,'Uninstall test.exe'),'test');
  for(const n of [0,1,2]) {
    const marker=path.join(old,'data','marker');
    fs.mkdirSync(path.dirname(marker));
    fs.writeFileSync(marker,'check'+n);
    cp.execFileSync(path.join(root,'run.exe'),[],options);
    assert.equal(fs.existsSync(marker),false);
    const recovered=path.join(newDir,'data','marker');
    assert.equal(fs.readFileSync(recovered,'utf8'),'check'+n);
    const prior=path.join(root,'TVBoxWin-Data'+(n?'-'+n:''));
    assert.equal(fs.existsSync(prior),false);
    fs.renameSync(path.dirname(recovered),prior);
    for(let j=0;j<=n;j++) assert.equal(fs.readFileSync(path.join(root,'TVBoxWin-Data'+(j?'-'+j:''),'marker'),'utf8'),'check'+j);
  }
});

// 仅在独立临时目录中运行测试程序。给 NSIS 的对话框预设回答，进程查询、
// WM_CLOSE、退出等待、强制关闭及备份仍执行实际的安装代码。
test('安装时确认退出，取消不动数据，后台窗口可退出且不误关同名实例', {
  skip: process.platform !== 'win32', timeout: 50000
}, async t => {
  const makensis = compiler();
  if (!makensis) return t.skip('本机未缓存 NSIS，可指定 MAKENSIS');
  const { setTimeout: delay } = require('node:timers/promises');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-nsis-'));
  const filename = 'Test TVBox ' + path.basename(root) + '.exe';
  const old = path.join(root, '旧版本 测试');
  const target = path.join(root, '新版本 测试');
  const other = old + ' backup';
  const processes = [];
  t.after(async () => {
    for (const child of processes) {
      if (child.exitCode === null && !child.signalCode) {
        child.kill();
        await new Promise(resolve => { child.once('exit', resolve); });
      }
    }
    if (path.dirname(root) === path.resolve(os.tmpdir()) && /^tvbox-nsis-[A-Za-z0-9]{6}$/.test(path.basename(root))) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 });
    }
  });
  for (const dir of [old, target, other]) fs.mkdirSync(dir);
  // 英文 Windows 上的默认 ANSI INI 无法保存下面的中文安装目录。
  const testIni = path.join(root, 'test.ini');
  fs.writeFileSync(testIni, '\uFEFF', 'utf16le');
  const build = path.resolve(__dirname, '../build');
  const installer = fs.readFileSync(path.join(build, 'installer.nsh'), 'utf8')
    .replace(/WriteRegStr SHELL_CONTEXT/g, 'WriteINIStr "$EXEDIR\\test.ini"')
    .replace(/ReadRegStr (\$\w+) (?:SHELL_CONTEXT|HKCU)/g, 'ReadINIStr $1 "$EXEDIR\\test.ini"')
    .replace(/DeleteRegValue SHELL_CONTEXT/g, 'DeleteINIStr "$EXEDIR\\test.ini"')
    .replace(/\$\{UAC_IsAdmin\}/g, '1 == 1');
  assert.doesNotMatch(installer, /\b(?:ReadReg|WriteReg|DeleteReg)\w+/);
  const guard = fs.readFileSync(path.join(build, 'running-app.nsh'), 'utf8');
  function simulate(mode, ...answers) {
    let i = 0;
    const script = guard.replace('${If} ${Silent}', '${If} ' + (mode === 'silent' ? '1 == 1' : '0 == 1'))
      .replace(/\/SD IDNO IDNO tvbox_cancel/g, () => '/SD ' + (answers[i++] ? 'IDYES' : 'IDNO') + ' IDNO tvbox_cancel')
      .replace('TVBOX_WAIT_EXIT 40', 'TVBOX_WAIT_EXIT 3')
      .replace('TVBOX_WAIT_EXIT 20', 'TVBOX_WAIT_EXIT 10');
    assert.equal(i, 2);
    fs.writeFileSync(path.join(root, 'running-app.nsh'), script);
    fs.writeFileSync(path.join(root, 'run.nsi'), [
      'Unicode true', '!include LogicLib.nsh', 'Name "TVBox QA"', 'RequestExecutionLevel user',
      'SilentInstall silent', 'OutFile "run.exe"', 'Var installMode',
      '!define INSTALL_REGISTRY_KEY "Test"', '!define UNINSTALL_FILENAME "Uninstall test.exe"',
      '!define APP_EXECUTABLE_FILENAME "' + filename + '"',
      '!define BUILD_RESOURCES_DIR "' + root + '"', installer,
      'Function .onInit', 'StrCpy $installMode "CurrentUser"',
      'StrCpy $INSTDIR "$EXEDIR\\新版本 测试"',
      'WriteINIStr "$EXEDIR\\test.ini" "Test" "InstallLocation" "$EXEDIR\\旧版本 测试"',
      'FunctionEnd', '!insertmacro customHeader',
      'Section "main"', '!insertmacro customCheckAppRunning', '!insertmacro customInstall',
      'WriteINIStr "$EXEDIR\\test.ini" "Test" "Done" "yes"', 'SectionEnd'
    ].join('\r\n'));
    const options = { cwd: root, windowsHide: true, timeout: 14000 };
    cp.execFileSync(makensis, ['/V2', '/INPUTCHARSET', 'UTF8', 'run.nsi'], options);
    const result = cp.spawnSync(path.join(root, 'run.exe'), [], options);
    assert.ifError(result.error);
    return result.status;
  }
  async function launch(file, args, ready) {
    const env = { ...process.env, QA_READY: path.join(root, ready) };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = cp.spawn(file, args, { env, cwd: root, windowsHide: true, stdio: 'ignore' });
    processes.push(child);
    for (let i = 0; i < 150 && !fs.existsSync(env.QA_READY); i++) {
      assert.equal(child.exitCode, null, ready + ' exited prematurely');
      await delay(50);
    }
    assert(fs.existsSync(env.QA_READY), ready);
    return child;
  }

  // 没有 data 的新安装也必须询问。另一个目录名故意带相同前缀。
  const stub = "require('fs').writeFileSync(process.env.QA_READY,'1');setTimeout(()=>{},75000)";
  for (const dir of [target, other]) fs.copyFileSync(process.execPath, path.join(dir, filename));
  const unrelated = await launch(path.join(other, filename), ['-e', stub], 'other-ready');
  assert.equal(simulate('manual', false), 0);
  assert(fs.readFileSync(testIni, 'utf16le').includes('InstallLocation=' + old), '模拟注册表应完整保留旧版中文路径');
  const busy = await launch(path.join(target, filename), ['-e', stub], 'busy-ready');
  assert.equal(simulate('manual', false), 1602);
  assert.equal(simulate('silent'), 1618);
  assert.equal(simulate('manual', true, false), 1602);
  await delay(60);
  assert.equal(busy.exitCode, null);
  assert.equal(simulate('manual', true, true), 0);
  await delay(90);
  assert.equal(busy.exitCode, 0);
  assert.equal(unrelated.exitCode, null);

  const electron = require('electron');
  const program = path.join(old, filename);
  fs.cpSync(path.dirname(electron), old, { recursive: true, filter: f => f !== electron });
  fs.copyFileSync(electron, program);
  const helper = path.join(root, 'app.cjs');
  fs.writeFileSync(helper, [
    "const { app, BrowserWindow } = require('electron');",
    "const fs = require('fs');",
    "app.setPath('userData',__dirname);app.disableHardwareAcceleration();",
    "app.commandLine.appendSwitch('disable-background-networking');",
    "let win, quitting = false;",
    "app.whenReady().then(() => {",
    "  win = new BrowserWindow({show:false});",
    "  require(" + JSON.stringify(path.resolve(__dirname, '../main/installer-close.js')) + ").handleInstallerClose(win,()=>{",
    "    quitting=true;fs.writeFileSync('graceful','1');setImmediate(()=>app.quit());",
    "  });",
    "  win.on('close', e=>{ if(!quitting) { e.preventDefault(); win.hide(); } });",
    "  win.close();",
    "  fs.writeFileSync(process.env.QA_READY,'1');",
    "});"
  ].join('\n'));
  const marker = path.join(old, 'data', 'marker');
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(marker, 'old-data');
  fs.writeFileSync(path.join(old, 'Uninstall test.exe'), 'test');
  const app = await launch(program, [helper], 'app-ready');
  assert.equal(simulate('manual', false), 1602);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'old-data');
  assert(!fs.existsSync(path.join(root, 'graceful')));
  assert.equal(simulate('manual', true, false), 0);
  await delay(100);
  assert(fs.existsSync(path.join(root, 'graceful')));
  assert.equal(app.exitCode, 0);
  assert.equal(unrelated.exitCode, null);
  assert.equal(fs.readFileSync(path.join(target, 'data', 'marker'), 'utf8'), 'old-data');
});
