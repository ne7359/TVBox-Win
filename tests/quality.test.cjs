const {test} = require('node:test');
const assert = require('node:assert/strict');
const quality = import('../renderer/js/player/quality.js');

test('清晰度按分辨率和码率排列，保留原始索引并排除纯音频', async () => {
  const {qualityChoices} = await quality;
  const levels = [
    {audioCodec:'mp4a.40.2',bitrate:128000},
    {height:1080,width:1920,bitrate:3000000,videoCodec:'avc1.640028'},
    {height:720,bitrate:1800000},
    {height:1080,width:1920,bitrate:6500000,videoCodec:'h264'},
    {bitrate:560000}
  ];
  const choices=qualityChoices(levels);
  assert.deepEqual(choices.map(c=>c.index),[3,1,2,4]);
  assert.deepEqual(choices.map(c=>c.label),['1080p','1080p','720p','560 kbps']);
  assert.equal(choices[0].detail,'6.5 Mbps · H.264');
  assert.equal(choices[1].detail,'3 Mbps · H.264');
  assert.equal(qualityChoices(levels.slice(0,2)).length,1);
  assert.deepEqual(qualityChoices([]),[]);
});

test('Hls.js 支持手动锁定当前画质、切换到索引 0 和恢复自动', async () => {
  const {selectHlsLevel} = await quality;
  const calls=[];
  const hls={
    levels:[{},{}],manualLevel:-1,
    get currentLevel(){return 1;},
    set currentLevel(n){calls.push(['switch',n]);this.manualLevel=n;},
    set loadLevel(n){calls.push(['lock',n]);this.manualLevel=n;}
  };
  for(const level of [1,1,0,7,-1])selectHlsLevel(hls,level);
  assert.deepEqual(calls,[['lock',1],['switch',0],['lock',-1]]);
  assert.equal(hls.manualLevel,-1);
});

test('不同清晰度只列出当前节目音轨，保留共享轨和用户选择的语言', async () => {
  const {programTracks,matchingTrack} = await import('../renderer/js/player/mpv.js');
  const list = [
    {id:1,lang:'zh',programs:[0]}, {id:2,lang:'zh',programs:[1]},
    {id:3,lang:'en',programs:[0,1]}, {id:4,lang:'ja'}
  ];
  const available = programTracks(list,{programs:[1]});
  assert.deepEqual(available.map(t=>t.id),[2,3,4]);
  assert.equal(matchingTrack(available,list[0]).id,2);
  assert.equal(matchingTrack(available,list[2]).id,3);
  assert.deepEqual(programTracks(list,undefined),list);
});

test('支持大小写混合的 M3U8 地址以及只通过格式声明的 HLS',async()=>{
  const {isHlsUrl}=await import('../renderer/js/spider.js');
  assert(isHlsUrl('https://media.example/top.M3U8?x=1'));
  assert(isHlsUrl('https://media.example/play','hls'));
  assert(isHlsUrl('https://media.example/play','application/vnd.apple.mpegurl'));
  assert(!isHlsUrl('https://media.example/video.mp4','mp4'));
});
