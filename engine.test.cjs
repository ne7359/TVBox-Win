const {test}=require('node:test');
const assert=require('node:assert/strict');
const engine=import('../renderer/js/player/engine.js');
test('自动模式保留 MPV 优先级，私有播放列表由兼容播放器解析',async()=>{
  const {chooseEngine}=await engine;
  const pick=overrides=>chooseEngine({native:true,preference:'auto',hls:true,media:'https://video.invalid/test.m3u8',...overrides});
  assert.equal(pick({headers:{Referer:'ok'}}),'mpv');
  assert.equal(pick({headers:{Authorization:'private'}}),'browser');
  assert.equal(pick({headers:{'Accept-Language':'zh-CN','Cache-Control':'no-cache'}}),'mpv');
  assert.equal(pick({headers:{Cookie:'private'},preference:'mpv'}),'browser');
  assert.equal(pick({media:'http://tvbox-engine.invalid/playlist'}),'browser');
  assert.equal(pick({hls:false,headers:{Cookie:'private'}}),'mpv');
  assert.equal(pick({preference:'browser'}),'browser');
  assert.equal(pick({native:false}),'browser');
});
test('同一播放选择只切换每种输出和解码方式一次，手动 MPV 不静默切浏览器',async()=>{
  const {recoverEngine}=await engine;
  const next=(recovery,opts)=>recoverEngine({recovery:recovery||{},preference:'auto',shared:true,started:true,...opts});
  const first=next(null,{reason:'texture'});
  assert.deepEqual(first,{texture:true});
  const second=next(first,{reason:'texture'});
  assert(second.software);
  const third=next(second);
  assert(third.browser);
  assert.equal(next(third),null);
  assert.equal(next(second,{preference:'mpv'}),null);
  assert.deepEqual(next(null,{started:false}),{browser:true});
  assert.deepEqual(next(null,{decoder:'software'}),{browser:true});
});
