'use strict';
const {app,protocol,session,BrowserWindow}=require('electron');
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
async function run(){
  const ses=session.defaultSession;
  bridge.init({dataRoot:root});
  await gateway.startServer({dataRoot:root});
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
}
app.whenReady().then(run).then(()=>finish(0),e=>{console.error(e);finish(1);});
function finish(code){
  bridge.stop();gateway.stopServer();app.exit(code);
}
