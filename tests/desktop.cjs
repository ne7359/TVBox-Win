'use strict';
const {app,protocol,session,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'),net=require('node:net');
const {setTimeout:delay}=require('node:timers/promises');
const root=process.env.TVBOX_TEST_DIR;
assert(root && fs.existsSync(root));
const project=process.env.TVBOX_TEST_ARCHIVE || path.join(__dirname,'..');
const local=name=>require(path.join(project,'main',name));
const internal=local('protocol');
internal.register(protocol);
app.setPath('userData',root);
app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{});
app.commandLine.appendSwitch('disable-background-networking');
process.env.TVBOX_OUTBOUND_PROXY='off';
delete process.env.TVBOX_WIN_BACKEND_PORT;
delete process.env.TVBOX_WIN_PORT;
process.env.TVBOX_PRELOAD_AUTOSTART='0';
const gateway=local('server');
const bridge=local('backend-bridge');
const listen=net.Server.prototype.listen;
net.Server.prototype.listen=function(address,...args){
  assert.equal(typeof address,'string');
  assert(address.startsWith('\\\\.\\pipe\\') || address.startsWith('/tmp/TVBoxWin-'));
  return listen.call(this,address,...args);
};
// 整个引擎和窗口都使用临时目录，只保存虚构的 WebDAV 配置，不发送测试连接。
async function testBackup(run, profile) {
  local('backup-import').initBackupImport({ ipcMain, root, profile });
  const until = async predicate => {
    for (let i = 0; i < 120; i++) {
      if (await run(predicate)) return;
      await delay(40);
    }
    throw Error('设置页等待超时 ' + predicate);
  };
  const read = "fetch('/website/api/db/json').then(r => r.json()).then(r => r.data)";
  const save = "document.querySelector('#btnWdSave')";
  await run("window.__gotoTab('data')");
  await until("document.querySelector('#wdPass').placeholder === '密码' && document.querySelector('#wdServer').value === ''");
  await run(`(async () => {
    const {refreshWebdav} = await import('./js/settings/backup.js');
    await refreshWebdav();
    document.querySelector('#wdServer').value='https://fixture.invalid';
    document.querySelector('#wdUser').value='sample';
    document.querySelector('#wdPass').value='fixture-179';
    ${save}.click();
  })()`);
  await until("document.querySelector('#wdPass').placeholder.includes('已保存')");
  await run("window.__gotoTab('data')");
  await run(`import('./js/settings/backup.js').then(m => m.refreshWebdav())`);
  assert.equal(await run("document.querySelector('#wdPass').value"), '');
  await run(save + '.click()');
  await until('!' + save + '.disabled');
  const db = await run(read);
  assert.equal(db.backup.webdav.pass, 'fixture-179');
  const rejected = await run("window.tvboxNative.importBackup('config', JSON.stringify({sites:[]}))");
  assert(rejected.error);
  const key = 'tvbox_search_history';
  const pack = { type: 'tvbox-win', version: 1, profile: { [key]: ['迁移测试'] }, engine: db };
  pack.engine.backup.webdav.user = 'changed';
  const restore = data => run("window.tvboxNative.importBackup('migration'," + JSON.stringify(JSON.stringify(data)) + ")");
  const result = await restore(pack);
  assert(!result.error, result.error);
  assert.equal((await run(read)).backup.webdav.user, 'changed');
  assert.deepEqual(profile({ op:'get', key }).value, ['迁移测试']);
  const snapshot = JSON.parse(fs.readFileSync(path.join(root, result.backup), 'utf8'));
  assert.equal(snapshot.engine.backup.webdav.user, 'sample');
  const undo = await restore(snapshot);
  assert(!undo.error, undo.error);
  assert.equal((await run(read)).backup.webdav.user, 'sample');
  assert.equal(profile({ op:'get', key }).value, null);
  console.log('PASS WebDAV keep password / reject subscription / migrate and restore local + engine data');
}
async function testSourceImport(profile) {
  // QTM 本地导入：中文名 .json 单仓存本机（local://），多仓文件展开为独立源。
  const key = 'tvbox_user_sources';
  profile({op:'put',key,revision:0,value:[{name:'内置',url:'builtin://node'}]});
  profile({op:'put',key:'tvbox_active_source_idx',revision:0,value:0});
  ipcMain.on('app:profile', (e, req) => {
    try { assert(internal.applicationFrame(e)); e.returnValue = profile(req); }
    catch (err) { e.returnValue = {error:err.message}; }
  });
  for (const name of ['info','cache','set-titlebar-theme','update-state']) {
    internal.handleApp(ipcMain, 'app:' + name, () => ({}));
  }
  const settings = new BrowserWindow({show:false,webPreferences:{sandbox:true,preload:path.join(project,'main','preload.js')}});
  const run = code => settings.webContents.executeJavaScript(code, true);
  settings.webContents.on('console-message', e => console.error('[settings]', e.message));
  await settings.loadURL(internal.ORIGIN + '/settings#tab=app');
  const importFile = (name, config) => run('(() => { const input=document.querySelector("#localSrcFile");'
    + ' const dt=new DataTransfer(); dt.items.add(new File([' + JSON.stringify(JSON.stringify(config)) + '],'
    + JSON.stringify(name) + ',{type:"application/json"})); input.files=dt.files;'
    + ' input.dispatchEvent(new Event("change",{bubbles:true})); })()');
  await importFile('我的片库.json', {sites:[{key:'demo',name:'示例站',type:1,api:'https://example.invalid/vod'}]});
  for (let i=0;i<50 && profile({op:'get',key}).value.length<2;i++) await delay(100);
  let saved = profile({op:'get',key}).value;
  assert.equal(saved.length, 2);
  assert.equal(saved[1].url, 'local://我的片库.json');
  await importFile('影视多仓.json', {urls:[{name:'保留',url:'https://example.invalid/选中.json'}]});
  for (let i=0;i<50 && profile({op:'get',key}).value.length<3;i++) await delay(100);
  saved = profile({op:'get',key}).value;
  assert.equal(saved.length, 3);
  assert.equal(saved[2].name, '保留');
  await testBackup(run, profile);
  settings.destroy();
  console.log('PASS settings / QTM Chinese JSON local import / warehouse file expansion / backup');
}
async function testPython() {
  const {createRuntime}=require(path.join(project,'lib/python/runtime.cjs'));
  const code = `
from base.spider import Spider
import os, requests
from Crypto.Cipher import AES
class Spider(Spider):
    def init(self, extend):
        self.name = extend
    def homeContent(self, filter):
        return {'list':[{'vod_name':self.name}], 'local':os.path.exists('C:/Users')}
    def categoryContent(self, tid, pg, filter, extend):
        return requests.post('https://media.example/list',data={'page':pg}).json()
    def detailContent(self, ids):
        self.selected = ids[0]
        return {'list':[{'vod_play_url':'第一集$1'}]}
    def playerContent(self, flag, id, vipFlags):
        return {'url':'https://media.example/'+self.selected+'.m3u8'}
`;
  const runtime=createRuntime('https://rules.example/test.py','测试站点',code,async input=>{
    assert.equal(input.method,'POST');
    assert.equal(input.body,'page=2');
    return {status:200,url:input.url,headers:{},bytes:Buffer.from('{"list":[{"vod_id":"123"}]}')};
  });
  try {
    await runtime.initialize();
    assert.deepEqual(await runtime.call('homeContent',[true]),{list:[{vod_name:'测试站点'}],local:false});
    const category=await runtime.call('categoryContent',['1','2',true,{}]);
    await runtime.call('detailContent',[[category.list[0].vod_id]]);
    assert.equal((await runtime.call('playerContent',['test','1',[]])).url,'https://media.example/123.m3u8');
    console.log('PASS isolated Python Spider / HTTP fixture / retained detail and play state');
  } finally {runtime.close();}
}

async function run(){
  const ses=session.defaultSession;
  bridge.init({dataRoot:root});
  const profile=local('profile').profile(root);
  await gateway.startServer({dataRoot:root,profile});
  internal.install(ses);
  const old=new BrowserWindow({show:false});
  ses.protocol.handle('http',()=>new Response('<!doctype html>',{headers:{'Content-Type':'text/html'}}));
  await old.loadURL('http://127.0.0.1:8990/');
  await old.webContents.executeJavaScript("localStorage.setItem('tvboxw_src_cache','fixture')");
  old.destroy();
  ses.protocol.unhandle('http');
  await local('legacy-storage').migrate({session:ses,BrowserWindow,root});
  bridge.start();
  const win=new BrowserWindow({show:false,webPreferences:{sandbox:true}});
  await win.loadURL('tvbox://app/assets/icon-192.png');
  assert.equal(await win.webContents.executeJavaScript("localStorage.getItem('tvboxw_src_cache')"),'fixture');
  for(let i=0;i<120;i++){
    const ok=await win.webContents.executeJavaScript("fetch('/health').then(r=>r.json()).then(x=>x.ok).catch(()=>false)");
    if(ok)break;
    await delay(140);
  }
  const stats=await win.webContents.executeJavaScript("Promise.all(['/health','/api/config','/website/api/status'].map(url=>fetch(url).then(r=>r.json()))).then(([h,c,s])=>[h.ok,c.video?.sites?.length,!!s.data])");
  console.log('engine',stats);
  assert(stats[0] && stats[1]>0 && stats[2]);
  const result=await win.webContents.executeJavaScript("fetch('/api/spider/push/4/play',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'https://example.invalid/test.mp4',flag:'test'})}).then(r=>r.json()).then(x=>x.url)");
  assert.equal(result,'https://example.invalid/test.mp4');
  const dest=path.join(root,'test.png');
  let handle;
  local('downloads').initDownloads({ipcMain:{handle:(_name,fn)=>handle=fn},root,downloadsDir:root,
    choose:async()=>({filePath:dest})});
  const frame={url:internal.ORIGIN+'/player.html'};
  const sender={senderFrame:frame,sender:{mainFrame:frame}};
  assert.deepEqual(handle({senderFrame:win.webContents.mainFrame,sender:win.webContents},'list'),[]);
  const url='/api/stream?url='+encodeURIComponent('http://tvbox-gateway.invalid/assets/icon-192.png');
  handle(sender,'add',{url,name:'fixture.mp4'});
  for(let i=0;i<100 && handle(sender,'list')[0]?.state!=='completed';i++)await delay(40);
  assert.equal(handle(sender,'list')[0].state,'completed');
  assert(fs.readFileSync(dest).equals(fs.readFileSync(path.join(project,'renderer','assets','icon-192.png'))));
  console.log('PASS application protocol, engine via named pipe, POST and downloads');
  win.destroy();
  await testSourceImport(profile);
  await testPython();
}
app.whenReady().then(run).then(()=>finish(0),e=>{console.error(e);finish(1);});
function finish(code){
  bridge.stop();gateway.stopServer();app.exit(code);
}
