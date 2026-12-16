'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs'), path=require('node:path');
const {shareOriginal,bestAvailable}=require('../backend/uc-media.cjs');
const config={shareDownloadUrl:'https://pc-api.uc.cn/1/clouddrive/file/download?pr=UCBrowser&fr=pc',driveUserAgent:'test'};
const account={shareDownloadHeaders:()=>({Referer:'https://drive.uc.cn'}),cookie:async()=>'fixture'};
const token={fid:'mock',shareFidToken:'test',shareId:'s',stoken:'st'};
function network(size,actual=size) {
  const state={probes:0,closed:false};
  const url='https://media.invalid/test';
  return {
    state,
    async post(api,data,options) {
      assert.equal(api,config.shareDownloadUrl);
      assert.equal(options.maxRedirects,0);
      assert.equal(options.headers.Cookie,'fixture');
      assert.deepEqual(data.fids,['mock']);
      return {status:200,data:{data:[{size,download_url:url}]}};
    },
    async get(uri,opts) {
      state.probes++;
      assert.equal(uri,url);
      assert.deepEqual(opts.headers,{'User-Agent':'test',Range:'bytes=0-0'});
      return {status:206,headers:{'content-range':'bytes 0-0/'+actual},data:{destroy(){state.closed=true;}}};
    }
  };
}
test('夸克取流仅使用网盘文件接口，不调用聊天或发消息接口',()=>{
  const engine=fs.readFileSync(path.join(__dirname,'../backend/index.js'),'utf8');
  assert.doesNotMatch(engine,/drive-social-api\.quark\.cn|convSendUrl|chat\/conv\/msg|batch_send|shouldUseSocialDownload|getSocialDownloadUrl/);
  assert(engine.includes('async getDownloadUrl(t){return this.getNormalDownloadUrl(t)}'));
});
test('UC 登录信息只交给指定的网盘 API，媒体探测和重定向不携带 Cookie',async()=>{
  const http=network(1250000000);
  assert.equal(await shareOriginal(http,account,token,config),'https://media.invalid/test');
  assert.deepEqual(http.state,{probes:1,closed:true});
  await assert.rejects(shareOriginal(http,account,token,{...config,shareDownloadUrl:'https://example.invalid/1/clouddrive/file/download'}),/地址无效/);
  await assert.rejects(shareOriginal(http,{...account,cookie:async()=>''},token,config),/登录/);
});
test('UC 标注大文件却返回短预览时拒绝误播，且不自动转存',async()=>{
  const http=network(1157979243,15340287);
  await assert.rejects(shareOriginal(http,account,token,config),/短预览/);
  assert.deepEqual(http.state,{probes:1,closed:true});
});
test('UC TV 在可用链接中选择最高分辨率，排除未授权项',()=>{
  const a={width:1920,height:1080,url:'https://media.invalid/hd'};
  const b={width:3840,height:2160,url:'https://media.invalid/uhd'};
  assert.equal(bestAvailable([a,b]),b.url);
  assert.equal(bestAvailable([{...b,accessable:false},a]),a.url);
  assert.equal(bestAvailable([{...b,accessible:0}]),'');
  assert.equal(bestAvailable([{...b,url:'file:///test'}]),'');
});
