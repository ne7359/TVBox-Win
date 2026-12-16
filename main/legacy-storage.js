'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {ORIGIN}=require('./protocol');

// The durable profile wins on every key. Only copy missing legacy browser
// values on first upgrade, leaving the old profile untouched for rollback.
// Run before creating any application windows. No connection to the former
// host is made, even if another program is now listening at that address.
async function migrate({session,BrowserWindow,root,port=8990}) {
  const marker=path.join(root,'.tvbox-origin-v1');
  if (fs.existsSync(marker)) return;
  const win=new BrowserWindow({show:false,webPreferences:{session,sandbox:true,nodeIntegration:false}});
  try {
    const blank=()=>new Response('<!doctype html><title>TVBox</title>',{headers:{'Content-Type':'text/html'}});
    session.protocol.handle('http',blank);
    let stored;
    try {
      await win.loadURL('http://127.0.0.1:'+port+'/__migration__');
      stored=await win.webContents.executeJavaScript(
        "Object.entries(localStorage).filter(([key])=>/^tvboxw?_/.test(key)&&!key.startsWith('tvbox_popup_payload_'))");
    } finally { session.protocol.unhandle('http'); }
    if (stored.length) {
      await win.loadURL(ORIGIN+'/assets/icon-192.png');
      await win.webContents.executeJavaScript(
        'for(const [k,v] of '+JSON.stringify(stored)+'){if(localStorage.getItem(k)===null)localStorage.setItem(k,v)}');
    }
    fs.writeFileSync(marker,'1');
  } finally {win.destroy();}
}
module.exports={migrate};
