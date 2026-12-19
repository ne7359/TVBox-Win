'use strict';
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const {download, allowedOrigins} = require('./http.cjs');

const ORIGIN='https://tvbox-python.invalid';
const {file_name:wheel} = require('pyodide/pyodide-lock.json').packages.pycryptodome;
const assets=new Map([
  ['/', ['text/html', '<!doctype html><meta charset="utf-8"><script src="/host.js"></script>']],
  ['/host.js', ['text/javascript', String.raw`
    const worker = new Worker('/worker.mjs',{type:'module'});
    window.runRule = data => new Promise(resolve => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = () => resolve({error:'Python 工作线程启动失败'});
      worker.postMessage(data);
    });
  `]],
  ['/worker.mjs',['text/javascript',null,path.join(__dirname,'worker.mjs')]],
  ['/spider.py',['text/plain',null,path.join(__dirname,'spider.py')]],
  ['/'+wheel,['application/octet-stream',null,path.join(__dirname,wheel)]]
]);
for (const name of ['pyodide.mjs','pyodide.asm.mjs','pyodide.asm.wasm','python_stdlib.zip','pyodide-lock.json']) {
  const mime=name.endsWith('.mjs')?'text/javascript':name.endsWith('.wasm')?'application/wasm':'application/octet-stream';
  assets.set('/'+name,[mime,null,require.resolve('pyodide/'+name)]);
}

function createRuntime(source, extend, code, request=download) {
  const {session,WebContentsView} = require('electron');
  const origins = allowedOrigins(code,source,extend);
  const ses = session.fromPartition('python-'+randomUUID(),{cache:false});
  const controller=new AbortController();
  let remaining=0, lastError='';
  ses.setPermissionCheckHandler(()=>false);
  ses.setPermissionRequestHandler((_wc,_perm,callback)=>callback(false));
  ses.on('will-download',e=>e.preventDefault());
  ses.webRequest.onBeforeRequest((details,cb)=>cb({cancel:!details.url.startsWith(ORIGIN+'/')}));
  ses.protocol.handle('https',async req=>{
    const url = new URL(req.url);
    if(url.origin!==ORIGIN) return new Response(null,{status:403});
    if(req.method==='POST' && url.pathname==='/request') {
      try {
        if (--remaining<0) throw Error('请求过多');
        const raw=await req.text();
        if(raw.length>300000) throw Error('请求过大');
        const input=JSON.parse(raw);
        const {bytes,...meta}=await request(input,controller.signal,origins);
        if (meta.status>=400) lastError='站点请求失败 HTTP '+meta.status;
        return Response.json({...meta,body:bytes.toString('base64')});
      } catch {
        lastError='Python 规则的站点请求未能完成';
        return Response.json({error:lastError});
      }
    }
    const asset=assets.get(url.pathname);
    if(!asset || req.method!=='GET') return new Response(null,{status:404});
    const policy="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; object-src 'none'; base-uri 'none'; worker-src "+
      (url.pathname==='/'?"'self'":"'none'");
    return new Response(asset[1] ?? await fs.readFile(asset[2]),{headers:{
      'Content-Type':asset[0],'Content-Security-Policy':policy,'Cache-Control':'no-store'
    }});
  });
  const view = new WebContentsView({webPreferences:{
    session:ses, sandbox:true, contextIsolation:true, nodeIntegration:false, nodeIntegrationInWorker:false,
    webSecurity:true, disableDialogs:true, backgroundThrottling:false
  }});
  const wc=view.webContents;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.on('will-navigate',e=>e.preventDefault());
  const loaded=wc.loadURL(ORIGIN+'/');
  function close() {
    if(controller.signal.aborted)return;
    controller.abort();
    if(!view.webContents.isDestroyed())view.webContents.close();
    ses.protocol.unhandle('https');
    ses.webRequest.onBeforeRequest(null);
  }
  async function invoke(data) {
    await loaded;
    remaining=12;
    lastError='';
    const res=await wc.executeJavaScript('window.runRule('+JSON.stringify(data)+')');
    remaining=0;
    if(res?.error) throw Error(String(res.error).slice(0,120));
    if(typeof res?.json!=='string'||res.json.length>4*1024*1024) throw Error('Python 规则响应格式错误或过大');
    const result=JSON.parse(res.json);
    if (!result || typeof result!=='object') throw Error('Python 规则未返回数据');
    if (lastError&&!result.list?.length&&!result.class?.length&&!result.url&&!result.error) throw Error(lastError);
    return result;
  }
  return {initialize:()=>invoke({source:code,extend}),call:(method,args)=>invoke({method,args}),close};
}
module.exports={createRuntime};
