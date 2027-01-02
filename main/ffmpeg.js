const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const {Transform} = require('stream');
const {createGunzip} = require('zlib');
const {pipeline} = require('stream/promises');
const exec = require('util').promisify(require('child_process').execFile);

// ffmpeg-static b6.0 官方发布与镜像解压后的摘要（按平台/架构）。
const FFMPEG_BUILDS = {
  'win32-x64': { digest: 'e9fd5e711debab9d680955fc1e38a2c1160fd280b144476cc3f62bc43ef49db1', file: 'ffmpeg.exe' },
  'darwin-arm64': { digest: 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584', file: 'ffmpeg' }
};
const BUILD_KEY = process.platform + '-' + process.arch;
const BUILD = FFMPEG_BUILDS[BUILD_KEY] || null;
const DIGEST = BUILD && BUILD.digest;
const URL_EXE = BUILD && `https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffmpeg-${BUILD_KEY}.gz`;
const options = { windowsHide:true, timeout:15000 };
function download(url,hops=5) {
  return new Promise((resolve,reject)=>{
    if (hops<0 || !url.startsWith('https://')) return reject(Error('下载地址无效'));
    const req=https.get(url, res=>{
      if (res.statusCode===200) return resolve(res);
      res.resume();
      if (res.statusCode>=300 && res.statusCode<400 && res.headers.location) {
        try { return resolve(download(new URL(res.headers.location,url).href,hops-1)); }
        catch(e) { return reject(e); }
      }
      reject(Error('HTTP '+res.statusCode));
    });
    req.setTimeout(120000,()=>req.destroy(Error('连接超时')));
    req.on('error',reject);
  });
}
async function verified(file) {
  const hash=crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex')===DIGEST;
}
module.exports = function component(root, fetchBinary=download) {
  let pending, ready, retryAt=0, failures=0;
  const status={state:'idle',bytes:0,error:''};
  async function locate() {
    try {
      const finder = process.platform === 'win32' ? ['where.exe', ['ffmpeg.exe']] : ['which', ['ffmpeg']];
      const { stdout }=await exec(finder[0], finder[1], options);
      const file=stdout.trim().split(/\r?\n/)[0];
      if (file) { await exec(file,['-version'],options); return file; }
    } catch {}
    if (!BUILD) throw Error('当前平台暂无内置 ffmpeg 组件：' + BUILD_KEY);
    const file=path.join(root(),'tools',BUILD.file);
    if (fs.existsSync(file) && await verified(file)) return file;
    const tmp=file+'.download';
    await fs.promises.mkdir(path.dirname(file),{recursive:true});
    status.state='downloading';
    status.bytes=0;
    try {
      const source=await fetchBinary(URL_EXE);
      const monitor=new Transform({
        transform(chunk,_encoding,done) {
          status.bytes+=chunk.length;
          if(status.bytes>81114624) return done(Error('组件大小异常'));
          done(null,chunk);
        }
      });
      await pipeline(source,createGunzip(),monitor,fs.createWriteStream(tmp));
      if (!await verified(tmp)) throw Error('组件校验失败');
      await fs.promises.rename(tmp,file);
      if (process.platform !== 'win32') await fs.promises.chmod(file, 0o755);
      await exec(file,['-version'],options);
      return file;
    } finally { await fs.promises.unlink(tmp).catch(()=>{}); }
  }
  function ensure(manual=false) {
    if (pending) return pending;
    if (ready && fs.existsSync(ready)) return Promise.resolve(ready);
    if (!manual && Date.now()<retryAt) return Promise.resolve(null);
    status.error=''; status.state='checking';
    pending=locate().then(file=>{
      ready=file; failures=0; status.state='ready';
      return file;
    }).catch(e=>{
      retryAt=Date.now()+Math.min(60000,2000*2**failures++);
      status.state='error';status.error=e.message;
      console.warn('[AudioPCM] 组件加载失败',e.message);
      return null;
    }).finally(()=>{pending=null;});
    return pending;
  }
  return {ensure,status};
};
