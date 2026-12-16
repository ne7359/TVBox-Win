'use strict';
// Windows x64. The compiler ships with the .NET Framework on supported Windows.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const root = path.resolve(__dirname, '..');
const output = path.join(root,'tools','mpv');
const scratch = path.join(root,'dist','native-build');
const url = 'https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261210/mpv-dev-x86_64-20261210-git-afd386480c.7z';
const archiveHash = '9f7cb0c52e4e1297aa5ab2e33fe59273b81646a8d93b9361042d8d4c875d3af5';
const dllHash = '0cdea144d82472c0fa7b74e6184d30cbea123d2bcad9f4f8dec9bded4fccb62a';
const digest = f => fs.existsSync(f) && createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const run = (cmd,args) => execFileSync(cmd,args,{windowsHide:true,stdio:'inherit',cwd:root});
fs.mkdirSync(output,{recursive:true});
const dll = path.join(output,'libmpv-2.dll');
if (digest(dll) !== dllHash) {
  fs.mkdirSync(scratch,{recursive:true});
  const archive = path.join(scratch,'mpv.7z');
  if (digest(archive)!==archiveHash) run('curl.exe',['-fLsS','--retry','2','--max-time','240',url,'-o',archive]);
  if (digest(archive)!==archiveHash) throw Error('libmpv archive checksum mismatch');
  run('tar.exe',['-xf',archive,'-C',scratch,'libmpv-2.dll']);
  const source = path.join(scratch,'libmpv-2.dll');
  if (digest(source)!==dllHash) throw Error('libmpv checksum mismatch');
  fs.copyFileSync(source,dll);
}
const compiler = path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
run(compiler,['/nologo','/platform:x64','/optimize+','/unsafe','/target:exe','/r:System.Web.Extensions.dll',
  '/out:'+path.join(output,'TVBoxPlayer.exe'),path.join(root,'native','Player.cs'),path.join(root,'native','MediaReader.cs'),path.join(root,'native','D3D11.cs')]);
