'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const {createHash}=require('node:crypto');
const { resolveSiteEngine }=require('../lib/ext-source-engine')._internal;
const { pythonSpec, localPythonSpec, readLocalPython, methodArgs, normalize }=require('../lib/sources/python');
const { publicUrl, requestHeaders, allowedOrigins, download }=require('../lib/python/http.cjs');

test('Python 入口先于同名 JS 旧语料，保留已有内置适配',()=>{
  const base='https://rules.example/group/';
  const site={type:3,name:'TVB云播',api:'./py/TVB云播.py'};
  assert.deepEqual(resolveSiteEngine(site,base),{engine:'python',python:new URL(site.api,base).href,ok:true});
  assert.equal(resolveSiteEngine({...site,api:'https://rules.example/file.PY?v=1'},base).engine,'python');
  assert.equal(resolveSiteEngine({...site,api:'./js/demo.js'},base).engine,'drpy');
  assert.equal(resolveSiteEngine({...site,name:'世界 • 听书'},base).alias,'bookaishijie');
  assert.equal(pythonSpec('./py/国色天香🔞TG @demo.py','http://plain.example/sub/config.json'),new URL('./py/国色天香🔞TG @demo.py','http://plain.example/sub/').href);
  assert.equal(pythonSpec('./a.py','http://localhost/sub/'),null);
  assert.equal(pythonSpec('./a.py','http://plain.example:8080/sub/'),null);
  assert.equal(resolveSiteEngine({type:3,name:'示例',api:'./py/demo.py'},'http://plain.example/sub/').engine,'python');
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

test('本地 py 文件夹：只读配置目录内相对 .py，防穿越与符号链接逃逸',async()=>{
  const os=require('node:os');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'qtm-local-py-'));
  try {
    fs.mkdirSync(path.join(root,'py'));
    const file=path.join(root,'py','国色天香🔞TG @demo.py');
    fs.writeFileSync(file,'class Spider:\n    pass\n');
    const spec=localPythonSpec('./py/国色天香🔞TG @demo.py',root);
    assert.equal(spec.file,file);
    assert.match((await readLocalPython(spec)).toString(),/class Spider/);
    // 引擎判定：本地目录下相对 .py 可用，无目录仍不支持
    const site={type:3,name:'示例',api:'./py/国色天香🔞TG @demo.py'};
    assert.equal(resolveSiteEngine(site,'local://',root).engine,'python');
    assert.equal(resolveSiteEngine(site,'local://').ok,false);
    // 穿越/绝对/盘符/协议/非 .py 一律拒绝
    for (const api of ['../evil.py','./py/../../evil.py','/etc/evil.py','C:\\evil.py',
      '\\\\server\\share\\evil.py','https://x.example/a.py','file:///a.py','./py/a.txt','./py/%2e%2e/%2e%2e/evil.py'])
      assert.equal(localPythonSpec(api,root),null,api);
    assert.equal(localPythonSpec('./py/a.py','relative/dir'),null);
    // 符号链接指向目录外：读取时拒绝
    const outside=fs.mkdtempSync(path.join(os.tmpdir(),'qtm-outside-'));
    try {
      fs.writeFileSync(path.join(outside,'evil.py'),'class Spider:\n    pass\n');
      fs.symlinkSync(path.join(outside,'evil.py'),path.join(root,'py','link.py'));
      await assert.rejects(readLocalPython(localPythonSpec('./py/link.py',root)),/不在配置目录内/);
    } finally { fs.rmSync(outside,{recursive:true,force:true}); }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('Python 垫片兼容 Session/未继承基类/homeVideoContent，AttributeError 带属性名与行号',async()=>{
  const {loadPyodide}=await import('pyodide');
  const py=await loadPyodide();
  py.registerJsModule('tvbox_http',{send(payload){
    const r=JSON.parse(payload);
    return JSON.stringify({status:200,url:r.url,headers:{'Content-Type':'application/json'},
      body:Buffer.from(JSON.stringify({echo:r.method})).toString('base64')});
  }});
  py.runPython(fs.readFileSync(path.join(__dirname,'../lib/python/spider.py'),'utf8'));
  const run=py.globals.get('_tvbox_call');
  const call=(source,method,args)=>{
    assert.equal(run(JSON.stringify({source,extend:''})),'{}');
    return JSON.parse(run(JSON.stringify({method,args})));
  };
  // requests.Session 是本地 py 包最常见写法，旧垫片缺失会报 AttributeError
  const session=call(
    "from base.spider import Spider\nimport requests\nfrom requests.exceptions import RequestException\n"+
    "class Spider(Spider):\n    def homeContent(self, filter):\n"+
    "        s=requests.Session(); s.headers.update({'User-Agent':'x'})\n"+
    "        return {'list':[{'vod_id':'1','vod_name':s.get('https://example.com/').json()['echo']}]}\n",
    'homeContent',[true]);
  assert.equal(session.list[0].vod_name,'GET');
  // 未继承基类、init/homeContent 少写参数也能跑，self.fetch 自动补上
  const standalone=call(
    "class Spider:\n    def init(self): pass\n    def homeContent(self):\n"+
    "        return {'list':[{'vod_id':'1','vod_name':self.fetch('https://example.com/').json()['echo']}]}\n",
    'homeContent',[true]);
  assert.equal(standalone.list[0].vod_name,'GET');
  // homeContent 只给分类时合并 homeVideoContent 列表
  const homeVideo=call(
    "from base.spider import Spider\nclass Spider(Spider):\n"+
    "    def homeContent(self, filter): return {'class':[{'type_id':'1','type_name':'a'}]}\n"+
    "    def homeVideoContent(self): return {'list':[{'vod_id':'9','vod_name':'hv'}]}\n",
    'homeContent',[true]);
  assert.equal(homeVideo.list[0].vod_name,'hv');
  // 缺失属性报错带属性名与规则行号
  const missing=call(
    "from base.spider import Spider\nclass Spider(Spider):\n"+
    "    def homeContent(self, filter):\n        return self.nope()\n",
    'homeContent',[true]);
  assert.match(missing.error,/AttributeError：缺少属性 nope，规则第 4 行/);
  run.destroy();
});

test('Python 垫片补齐 urllib3 子模块与 bs4 常用查找',async()=>{
  const {loadPyodide}=await import('pyodide');
  const py=await loadPyodide();
  py.registerJsModule('tvbox_http',{send(payload){
    const r=JSON.parse(payload);
    return JSON.stringify({status:200,url:r.url,headers:{},
      body:Buffer.from('hello').toString('base64')});
  }});
  py.runPython(fs.readFileSync(path.join(__dirname,'../lib/python/spider.py'),'utf8'));
  const run=py.globals.get('_tvbox_call');
  const call=(source,method,args)=>{
    assert.equal(run(JSON.stringify({source,extend:''})),'{}');
    return JSON.parse(run(JSON.stringify({method,args})));
  };
  // urllib3 常见导入形态：子模块、requests.packages 别名、pyopenssl 注入、PoolManager
  const urllib=call(
    "import urllib3\nfrom urllib3.util import Retry\nfrom urllib3.util.retry import Retry as R2\n"+
    "from urllib3.exceptions import InsecureRequestWarning\n"+
    "from requests.packages.urllib3.exceptions import InsecureRequestWarning as W2\n"+
    "import urllib3.contrib.pyopenssl\nurllib3.contrib.pyopenssl.inject_into_urllib3()\n"+
    "urllib3.disable_warnings(InsecureRequestWarning)\n"+
    "class Spider:\n    def homeContent(self, filter):\n"+
    "        pool=urllib3.PoolManager(retries=Retry(total=3))\n"+
    "        resp=pool.request('GET','https://example.com/')\n"+
    "        return {'list':[{'vod_id':'1','vod_name':resp.data.decode(),'vod_remarks':str(resp.status)}]}\n",
    'homeContent',[true]);
  assert.equal(urllib.list[0].vod_name,'hello');
  assert.equal(urllib.list[0].vod_remarks,'200');
  // bs4 常用子集：lxml 解析器名、find/find_all/select/select_one、text/attrs/get
  const bs4=call(
    "from bs4 import BeautifulSoup\n"+
    "html=\"<ul class='list'><li class='item on'><a href='/v/1' title='一'>第一集</a><span>HD</span></li>"+
    "<li class='item'><a href='/v/2'>第二集</a></li></ul><div class='info'><img src='/p.jpg'></div>\"\n"+
    "class Spider:\n    def homeContent(self, filter):\n"+
    "        soup=BeautifulSoup(html,'lxml')\n"+
    "        items=soup.select('ul.list > li.item')\n"+
    "        a=soup.find('a', href='/v/1')\n"+
    "        return {'list':[{'vod_id':a['href'],'vod_name':a.text,\n"+
    "          'vod_remarks':items[0].find('span').get_text(),\n"+
    "          'vod_pic':soup.select_one('div.info img').get('src'),\n"+
    "          'vod_year':str(len(items)),'vod_area':soup.find_all('li', class_='on')[0].a['title'],\n"+
    "          'vod_lang':soup.select('li:nth-of-type(2) a')[0].text}]}\n",
    'homeContent',[true]);
  assert.deepEqual(bs4.list[0],{vod_id:'/v/1',vod_name:'第一集',vod_remarks:'HD',
    vod_pic:'/p.jpg',vod_year:'2',vod_area:'一',vod_lang:'第二集'});
  // 不支持的 CSS 选择器明确报错并带规则行号
  const unsupported=call(
    "from bs4 import BeautifulSoup\nclass Spider:\n    def homeContent(self, filter):\n"+
    "        return BeautifulSoup('<p>x</p>','html.parser').select('p:hover')\n",
    'homeContent',[true]);
  assert.match(unsupported.error,/NotImplementedError：不支持的 CSS 选择器 :hover，规则第 4 行/);
  run.destroy();
});
