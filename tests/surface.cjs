'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {nativeImage}=require('electron');

module.exports=async function verifySurface(player,root,until) {
  const wc=player.webContents;
  wc.setBackgroundThrottling(false);
  const run=s=>wc.executeJavaScript(s,true);
  const surface=await run("document.querySelector('.mpv-output').dataset.surface");
  await run("document.querySelector('video').pause()");
  await run("document.querySelector('#btnWebFs').click()");
  assert(await run("document.documentElement.classList.contains('is-webfs')"));
  await run("document.querySelector('#btnWebFs').click()");
  await run("document.querySelector('#btnFs').click()");
  await until(()=>run("!!document.fullscreenElement"));
  await run("document.querySelector('#btnFs').click()");
  await until(()=>run("!document.fullscreenElement"));
  console.log('PASS enter and exit web and HTML fullscreen');
  for (const w of [1280,1920,3840,960,3840]) {
    const h=w*9/16;
    await run("(()=>{const v=document.querySelector('video');v.style.width=Math.ceil("+w+"/devicePixelRatio)+'px';v.style.height=Math.ceil("+h+"/devicePixelRatio)+'px'})()");
    await until(()=>run("(()=>{const c=document.querySelector('.mpv-output');return c && Math.abs(c.width-"+w+")<4 && Math.abs(c.height-"+h+")<4})()"));
  }
  const zoom=wc.getZoomFactor();
  for (const z of [1.25,0.8,1.5,zoom]) {
    wc.setZoomFactor(z);
    await until(()=>run("(()=>{const v=document.querySelector('#video'),c=document.querySelector('.mpv-output');const f=Math.min(1,v.clientWidth*devicePixelRatio/v.videoWidth,v.clientHeight*devicePixelRatio/v.videoHeight);return Math.abs(c.width-v.videoWidth*f)<4 && Math.abs(c.height-v.videoHeight*f)<4;})()"));
  }
  console.log('PASS device pixel ratio changes at fixed CSS dimensions');
  const dest=path.join(root,'test-shot.png');
  const saved=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('screenshot timed out')),6000);
    wc.session.once('will-download',(_e,item)=>{
      item.setSavePath(dest);
      item.once('done',(_e,state)=>{
        clearTimeout(timer);
        if(state!=='completed')reject(Error(state));
        else resolve();
      });
    });
  });
  await run("document.querySelector('#btnShot').click()");
  await saved;
  const shot=nativeImage.createFromBuffer(fs.readFileSync(dest));
  assert.deepEqual(shot.getSize(),{width:3840,height:2160});
  const colors=new Set(shot.resize({width:24}).toBitmap());
  assert(colors.size>=24,'blank screenshot');
  await run("document.querySelector('#btnRotate').click();document.querySelector('video').play()");
  await until(()=>run("document.querySelector('.mpv-output').style.transform.includes('90deg')"));
  const captured=await run('('+capture.toString()+')()');
  assert(captured);
  assert.equal(await run("document.querySelector('.mpv-output').dataset.surface"),surface);
  console.log('PASS paused resize x5, 3840x2160 screenshot, rotate and captureStream',surface);
};

// Exercise the PiP video source without putting a floating window on the desktop.
async function capture() {
  const stream=document.querySelector('.mpv-output').captureStream();
  const pip=document.createElement('video');
  pip.hidden=pip.muted=true;
  document.body.append(pip);
  pip.srcObject=stream;
  try {
    const gotFrame=new Promise(resolve=>pip.requestVideoFrameCallback(()=>resolve(true)));
    await pip.play();
    return await Promise.race([gotFrame,new Promise(resolve=>setTimeout(()=>resolve(false),3000))]);
  } finally {
    stream.getTracks().forEach(track=>track.stop());
    pip.remove();
  }
}
