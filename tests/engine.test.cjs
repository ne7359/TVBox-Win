const {test}=require('node:test');
const assert=require('node:assert/strict');
const engine=import('../renderer/js/player/engine.js');
test('特殊请求头与内部媒体清单可通过网关交给 MPV，禁止把管理接口送给原生播放器',async()=>{
  const {chooseEngine}=await engine;
  const pick=overrides=>chooseEngine({native:true,preference:'auto',hls:true,media:'https://video.invalid/test.m3u8',...overrides});
  assert.equal(pick({headers:{Referer:'ok'}}),'mpv');
  assert.equal(pick({headers:{Authorization:'private'}}),'mpv');
  assert.equal(pick({headers:{Cookie:'private'},preference:'mpv'}),'mpv');
  assert.equal(pick({media:'http://tvbox-engine.invalid/spider/demo/3/proxy/hls/playlist.m3u8'}),'mpv');
  assert.equal(pick({headers:{Cookie:'private'},preference:'browser'}),'browser');
  assert.equal(pick({headers:{Cookie:'private'},recovery:{browser:true}}),'browser');
  assert.equal(pick({media:'https://user:pass@example.test/v.m3u8'}),'browser');
  assert.equal(pick({headers:{'Accept-Language':'zh-CN','Cache-Control':'no-cache'}}),'mpv');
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
test('HEVC/4K 自动走 libmpv，Chromium 解码失败自动切换且不循环',async()=>{
  const {chooseEngine,recoverEngine,isHevcLikely}=await engine;
  assert.equal(isHevcLikely('https://cdn.example/movie.2160p.HEVC.mkv'),true);
  assert.equal(isHevcLikely('原盘 4K'),true);
  assert.equal(isHevcLikely('https://cdn.example/movie.1080p.h264.mp4'),false);
  const pick=overrides=>chooseEngine({native:true,preference:'browser',hls:false,
    media:'https://video.invalid/movie.mkv',...overrides});
  assert.equal(pick({}),'browser');
  assert.equal(pick({hevc:true}),'mpv');
  assert.equal(pick({recovery:{forceMpv:true}}),'mpv');
  // 私有头 HLS 由本机网关取流（私有头只发原站）、libmpv 解码，HEVC 照常走 mpv；
  // mpv 已失败（browser 恢复）不切回防循环
  assert.equal(pick({hevc:true,hls:true,media:'https://video.invalid/x.m3u8',headers:{Cookie:'p'}}),'mpv');
  assert.equal(pick({hevc:true,recovery:{browser:true}}),'browser');
  assert.equal(pick({hevc:true,native:false}),'browser');
  // HEVC 起播前 mpv 失败：先降级软解重试，再退 Chromium
  const soft=recoverEngine({reason:'error',started:false,preference:'auto',shared:true,recovery:{},hevc:true});
  assert.deepEqual(soft,{software:true});
  assert.deepEqual(recoverEngine({reason:'error',started:false,preference:'auto',shared:true,recovery:soft,hevc:true}),{software:true,browser:true});
});
