'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const {createHash}=require('node:crypto');
const { resolveSiteEngine }=require('../lib/ext-source-engine')._internal;
const { pythonSpec, methodArgs, normalize }=require('../lib/sources/python');
const { publicUrl, requestHeaders, allowedOrigins, download }=require('../lib/python/http.cjs');

test('Python 入口先于同名 JS 旧语料，保留已有内置适配',()=>{
  const base='https://rules.example/group/';
  const site={type:3,name:'TVB云播',api:'./py/TVB云播.py'};
  assert.deepEqual(resolveSiteEngine(site,base),{engine:'python',python:new URL(site.api,base).href,ok:true});
  assert.equal(resolveSiteEngine({...site,api:'https://rules.example/file.PY?v=1'},base).engine,'python');
  assert.equal(resolveSiteEngine({...site,api:'./js/demo.js'},base).engine,'drpy');
  assert.equal(resolveSiteEngine({...site,name:'世界 • 听书'},base).alias,'bookaishijie');
  assert.equal(pythonSpec('./a.py','http://plain.example/sub/'),null);
  assert.equal(pythonSpec('file:///local.py',base),null);
});

test('Python 兼容层使用 Spider 调用约定，保留分页、线路、选集 ID 和安全请求头',()=>{
  assert.deepEqual(methodArgs('category',{tid:0,pg:3,extend:{year:'2026'}}),['categoryContent',['0','3',true,{year:'2026'}]]);
  assert.deepEqual(methodArgs('detail',{id:42}),['detailContent',[['42']]]);
  assert.deepEqual(methodArgs('play',{id:'1@0@23',flag:'高清'}),['playerContent',['高清','1@0@23',[]]]);
  assert.deepEqual(methodArgs('search',{wd:'电影',pg:2}),['searchContent',['电影',false,'2']]);
  assert.throws(()=>methodArgs('unknown',{}));
  const result=normalize({url:'https://media.example/video.m3u8',header:{'User-Agent':'demo',Connection:'close'}},'play');
  assert.deepEqual(result.header,{'user-agent':'demo'});
  assert.equal(normalize({list:[{vod_pic:'file:///x'}]},'category').list[0].vod_pic,'');
  const posters=normalize({list:[{cover:'/covers/1.jpg'}, {pic_url:'http://localhost/a.jpg',poster:'//img.example/b.jpg'}]},'home','https://rules.example/js/a.py');
  assert.deepEqual(posters.list.map(x=>x.vod_pic),['https://rules.example/covers/1.jpg','https://img.example/b.jpg']);
  assert.equal(posters.list[1].pic_url,'');
});

test('Python 请求限于声明的公网域名，不接受本地资源和凭据头',async()=>{
  for (const url of ['file:///movie','http://localhost/test','https://127.0.0.1','http://10.1.0.1','https://[::1]/',
    'http://tvbox-engine.invalid/config','https://user@video.example','https://example.org:8000/']) assert.throws(()=>publicUrl(url));
  const origins=allowedOrigins('host="https://cdn.example"','https://rules.example/file.py','');
  assert.deepEqual([...origins],['https://rules.example','https://cdn.example']);
  await assert.rejects(download({url:'https://unknown.example/video'},new AbortController().signal,origins),/未声明/);
  assert.deepEqual(requestHeaders({Host:'x',Cookie:'test',Authorization:'test',Referer:'https://cdn.example/'}),{referer:'https://cdn.example/'});
});

test('随包 Python 依赖与 Pyodide 锁定的版本和校验值一致',()=>{
  const info=require('pyodide/pyodide-lock.json').packages.pycryptodome;
  const bytes=fs.readFileSync(path.join(__dirname,'../lib/python',info.file_name));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),info.sha256);
});

test('备用站点只匹配同名可用的不同接口，保留原站和订阅归属',async()=>{
  const {alternateSite}=await import('../renderer/js/home/alternate.js');
  const current={name:'厂长 • 影视',api:'./script.js'};
  const alt={key:'alt',name:'厂长资源',type:1,api:'https://alt.example/vod/'};
  assert.equal(alternateSite(current,[{...alt,name:'长资源'},{...alt,_ok:false},{...alt,type:3}]),null);
  assert.equal(alternateSite(current,[alt]),alt);
  assert.equal(alternateSite(alt,[alt]),null);
});
