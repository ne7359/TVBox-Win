// 下载 IINA 预编译 libmpv dylibs（GPL-3.0，见 tools/mpv-mac/NOTICE-IINA.txt）
// 用法: node scripts/download-iina-dylibs.cjs <arm64|x86_64> [version]
// 产物: tools/mpv-mac/lib/*.dylib（不进 git，CI 打包时下载）
const fs=require('node:fs'),path=require('node:path');
const arch=process.argv[2], version=process.argv[3]||'latest';
if(!['arm64','x86_64'].includes(arch)){console.error('arch 必须是 arm64 或 x86_64');process.exit(1);}
const base=`https://iina.io/dylibs/${version}/${arch}`;
const out=path.join(__dirname,'..','tools','mpv-mac','lib');
(async()=>{
  const list=(await (await fetch(`${base}/filelist.txt`)).text()).trim().split(/\s+/);
  fs.rmSync(out,{recursive:true,force:true}); fs.mkdirSync(out,{recursive:true});
  let total=0;
  for(const f of list){
    const buf=Buffer.from(await (await fetch(`${base}/${f}`)).arrayBuffer());
    if(buf.length<4||buf.readUInt32LE(0)!==0xfeedfacf) throw Error(f+' 不是 Mach-O 64 位库');
    fs.writeFileSync(path.join(out,f),buf); total+=buf.length;
    console.log(f,(buf.length/1048576).toFixed(2)+' MB');
  }
  if(!list.includes('libmpv.2.dylib')) throw Error('清单缺 libmpv.2.dylib');
  console.log(`完成 ${list.length} 个库，共 ${(total/1048576).toFixed(1)} MB -> ${out}`);
})().catch(e=>{console.error(e);process.exit(1);});
