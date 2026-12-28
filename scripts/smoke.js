const fs=require('fs');
const path=require('path');
const os=require('os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-electron-test-'));
const script=path.resolve(__dirname,'..','tests',['desktop','boot'].includes(process.argv[2])?process.argv[2]+'.cjs':'smoke.cjs');
try {
  const env={...process.env,TVBOX_TEST_DIR:root};
  delete env.ELECTRON_RUN_AS_NODE;
  const timeout = env.TVBOX_TEST_NEXT || (process.argv[2]==='boot' && env.TVBOX_BENCH_MS) ? 100000 : 75000;
  require('child_process').execFileSync(require('electron'),[script],{env,stdio:'inherit',windowsHide:true,timeout});
} finally {
  if (path.dirname(root)===path.resolve(os.tmpdir()) && /^tvbox-electron-test-[a-zA-Z0-9]{6}$/.test(path.basename(root))) {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}
