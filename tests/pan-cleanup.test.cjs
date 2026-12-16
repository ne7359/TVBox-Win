'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

// Run only the two relevant methods of the shipped bundle with in-memory
// dependencies. No credentials, network, timers or actual file operations.
test('百度原画只处理本次新转存的单个文件，不列举目录或清空回收站',async()=>{
  const src=fs.readFileSync(path.join(__dirname,'../backend/index.js'),'utf8');
  assert(!src.includes('/api/recycle/clear'));
  assert(!src.includes('this.cleanupSaveDir('));
  const create=src.match(/async createPlayLinks\(t,n,s\)\{let c="",l=await this\.shareCookieForToken[^]*?(?=async createUnlimitedLinks)/)?.[0];
  const cleanup=src.match(/scheduleDelete\(t,n\)\{[^]*?(?=async delete\(t,n,s\))/)?.[0];
  assert(create && cleanup,'Update the offline checks with the engine version');
  const pending=[],removed=[];
  const methods=vm.runInNewContext('({'+create+','+cleanup+'})',{
    Pr:{saveDirName:'sample'},
    setTimeout(fn){pending.push(fn); return {}; }
  },{timeout:1000});
  const mock={...methods,shareCookieForToken:async()=>'',createFolder:async()=>{},
    doStore:async()=>'/sample/fixture.mkv',getDownloadUrl:async()=> 'test',playerHeaders:()=>({}),
    getBdsToken:async()=> 'mock', playCache:{put(){}},delete:async f=>removed.push(f)};
  for (const value of ['/sample','/sample/','/other/fixture.mkv','/sample/../other','/sample/..',
    '/sample/sub/file','/sample/..\\file',['/sample/other.mkv']]) mock.scheduleDelete(value,'');
  assert.equal(pending.length,0);
  const link=await mock.createPlayLinks({},'','');
  assert.equal(link.playUrl,'test');
  assert.equal(pending.length,1);
  await pending[0]();
  assert.deepEqual(removed,['/sample/fixture.mkv']);
});
