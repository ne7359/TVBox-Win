'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {once} = require('node:events');
const {atomic} = require('./profile');
const {trusted, applicationFrame, ORIGIN} = require('./protocol');
const {get,GATEWAY} = require('../lib/transport');

// Chromium's DownloadManager cannot resume a custom-scheme URL. Keep the
// existing queue and save dialog, but read the same media pipe as the player.
function initDownloads({ipcMain,root,downloadsDir,choose=opts=>require('electron').dialog.showSaveDialog(opts)}) {
  const file=path.join(root,'downloads.json');
  let current=null, history=[];
  try {
    const past=JSON.parse(fs.readFileSync(file,'utf8'));
    if (Array.isArray(past)) history=past.slice(0,50);
  } catch {}
  const queue=[];
  const save=()=>{try {atomic(file,JSON.stringify(history));} catch {}};
  async function next() {
    if (current || !queue.length) return;
    const job=current=queue.shift();
    const controller=job.controller=new AbortController();
    let state='failed', temp;
    try {
      const {canceled,filePath}=await choose({defaultPath:path.join(downloadsDir,job.name)});
      if (canceled || !filePath || controller.signal.aborted) {state='cancelled';return;}
      temp=path.join(path.dirname(filePath),'.tvbox-'+job.id+'.part');
      const req=get(job.url,{signal:controller.signal,headers:{range:'bytes=0-'}});
      const [response]=await once(req,'response');
      if (![200,206].includes(response.statusCode)) {response.destroy();return;}
      job.total=Number(response.headers['content-length'])||0;
      job.stream=response;
      job.state='running';
      response.on('data',chunk=>{job.bytes+=chunk.length;});
      await pipeline(response,fs.createWriteStream(temp,{flags:'wx'}),{signal:controller.signal});
      if (!job.bytes || (job.total && job.bytes!==job.total) || controller.signal.aborted) return;
      await fs.promises.rename(temp,filePath);
      temp=null;
      state='completed';
    } catch { state=job.bytes?'interrupted':'failed'; }
    finally {
      if (temp) await fs.promises.unlink(temp).catch(()=>{});
      if (controller.signal.aborted && state!=='completed') state='cancelled';
      history.unshift({id:job.id,name:job.name,state,bytes:job.bytes,at:Date.now()});
      history=history.slice(0,50);save();current=null;setImmediate(next);
    }
  }
  ipcMain.handle('app:downloads',(e,action,payload={})=>{
    if (!applicationFrame(e)) return [];
    if (action==='add') {
      const url=new URL(payload.url,ORIGIN);
      if (!trusted(url) || url.pathname!=='/api/stream' || !/^https?:\/\//.test(url.searchParams.get('url'))) throw Error('视频链接无效');
      const name=String(payload.name).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');
      if (!/\.(mp4|mkv|ts|flv|webm|mov|m4v)$/i.test(name) || name.length>180) throw Error('不支持的文件名');
      queue.push({id:randomUUID(),url:GATEWAY+'/api/stream/continuous'+url.search,name,bytes:0,state:'waiting'});
      next();
    } else if (action==='clear') {history=[];save();}
    else if (payload.id && current?.id===payload.id) {
      if(action==='pause' && current.stream) {current.stream.pause();current.state='paused';}
      if(action==='resume' && current.stream) {current.stream.resume();current.state='running';}
      if(action==='cancel') current.controller.abort();
    } else if (action==='cancel') {
      const idx=queue.findIndex(j=>j.id===payload.id);
      if(idx>=0) queue.splice(idx,1);
    }
    const rows=queue.map(({name,id})=>({name,id,state:'queued'}));
    if(current) {
      const {id,name,state,bytes,total}=current;
      rows.unshift({id,name,state,bytes,total});
    }
    return [...rows,...history];
  });
}
module.exports={initDownloads};
