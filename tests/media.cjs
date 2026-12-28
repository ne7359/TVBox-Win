// 可选端到端媒体测试。没有系统 FFmpeg 时由应用的组件模块在独立临时目录准备。
// 只使用合成音视频、字幕及内部管道请求。
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), assert = require('assert/strict'), cp = require('child_process'), { once } = require('events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-media-'));
const {listen,fetch,base:gateway}=require('./pipe-fixture.cjs');
let panRequests = 0;
const origin = http.createServer((req, res) => {
 if (req.url.startsWith('/spider/')) panRequests++;
 const file = path.basename(req.url);
 if (!fs.existsSync(path.join(dir, file))) return res.writeHead(404).end();
 const buf = fs.readFileSync(path.join(dir, file));
 if (file.endsWith('.m3u8')) return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(buf);
 const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
 let s = +m?.[1] || 0, e = Math.min(Number(m?.[2] || buf.length - 1), buf.length - 1);
 if (s >= buf.length) return res.writeHead(416).end();
 res.writeHead(m ? 206 : 200, { 'content-type': file.endsWith('mp4') ? 'video/mp4' : 'video/x-matroska', 'content-length': e - s + 1, 'accept-ranges': 'bytes', ...(m ? { 'content-range': 'bytes ' + s + '-' + e + '/' + buf.length } : {}) });
 res.end(buf.subarray(s, e + 1));
});
(async() => {
const backend=await listen(origin); process.env.TVBOX_PRELOAD_AUTOSTART = '0';
const component = require('../main/ffmpeg')(() => dir);
let ff = await component.ensure();
console.log('component', component.status);
if (!ff) throw Error('FFmpeg not ready');
function make(...params) { cp.execFileSync(ff, ['-v', 'error', '-nostdin', ...params], { cwd: dir, windowsHide: true, timeout: 35000 }); }
fs.writeFileSync(path.join(dir, 's.srt'), '1\n00:00:00,500 --> 00:00:01,800\nEpisode 1\n\n2\n00:00:02,000 --> 00:00:03,800\nSecond line\n');
make('-f', 'lavfi', '-i', 'testsrc2=size=360x240:rate=24:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-i', 's.srt', '-map', '0', '-map', '1', '-map', '1', '-map', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a:0', 'ac3', '-c:a:1', 'aac', '-c:s', 'srt', 'sample.mkv');
make('-i', 'sample.mkv', '-map', '0:v', '-map', '0:a:1', '-map', '0:s:0', '-c', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', 'sample.mp4');
make('-i', 'sample.mkv', '-map', '0', '-c', 'copy', '-c:s', 'ass', 'ass.mkv');
make('-i', 'sample.mkv', '-map', '0:v', '-map', '0:a', '-c', 'copy', '-movflags', '+faststart', 'mixed.mp4');
make('-i', 'sample.mp4', '-sn', '-c', 'copy', '-f', 'hls', '-hls_time', '2', 'sample.m3u8');
// 独立音视频复用的两档 HLS，验证真实换档（包括已完全缓冲的短片）。
make('-f','lavfi','-i','testsrc2=size=640x360:rate=24:duration=28',
 '-f','lavfi','-i','sine=frequency=330:duration=28',
 '-filter_complex','[0:v]split=2[a][b];[a]scale=320:180[lo];[b]scale=640:360[hi]',
 '-map','[lo]','-map','1:a','-map','[hi]','-map','1:a',
 '-c:v','libx264','-preset','ultrafast','-b:v:0','250k','-b:v:1','900k','-threads','3',
 '-g','48','-keyint_min','48','-sc_threshold','0','-c:a','aac','-b:a','96k',
 '-var_stream_map','v:0,a:0 v:1,a:1','-f','hls','-hls_time','2','-hls_list_size','0',
 '-master_pl_name','master.m3u8','-hls_segment_filename','s%v_%02d.ts','index%v.m3u8');
// 用小画面长片覆盖真实的 18 分 41 秒续播位置，验证没有从头扫描整个文件。
make('-f', 'lavfi', '-i', 'color=c=navy:size=192x108:rate=12:duration=1160', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1160', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-g', '48', '-ar', '48000', '-ac', '2', '-c:a', 'eac3', '-b:a', '128k', 'long.mkv');
const gw = require('../main/server');
await gw.startServer({dataRoot:dir});
const base = gateway + '/api/';
const url = ext => encodeURIComponent(backend + '/sample.' + ext);
const fetch0 = async (route, options) => fetch(base + route, { signal: AbortSignal.timeout(10000), ...options });
try {
 for (const ext of ['mkv', 'mp4']) {
  const tracks = await (await fetch0('media_tracks?url=' + url(ext))).json();
  console.log(ext, tracks.audioTracks?.map(t => t.codec), tracks.subtitleTracks?.map(t => t.codec), tracks.error);
  assert.equal(tracks.audioTracks.length, ext === 'mkv' ? 2 : 1);
  assert.equal(tracks.subtitleTracks.length, 1);
  for (let i = 0; i < 2; i++) {
    const reply = await fetch0('subtitle/embed?url=' + url(ext) + '&track=' + tracks.subtitleTracks[0].trackId);
    const events = (await reply.text()).trim().split('\n').map(line => JSON.parse(line));
    const done = events.at(-1);
    console.log(ext, i === 0 ? 'fresh' : 'cached', done.type, done.cues, done.error || '');
    assert.equal(done.type, 'done');
    assert(done.text.includes('Episode 1') && done.text.includes('Second line'));
    if (!i) assert.equal(events.filter(e => e.type === 'blocks').flatMap(e => e.blocks).length, 2);
  }
  if (ext === 'mkv') {
    const tap = require('../lib/mkv-tap').createSubtitleTap('mock', tracks.subtitleTracks.map(t => ({ id: t.trackId, codec: t.codec })));
    const data = fs.readFileSync(path.join(dir, 'sample.mkv'));
    for (let i = 0; i < data.length; i += 512)tap.feed(i, data.subarray(i, i + 512));
    console.log('tap blocks', tap.events.length);
    assert.equal(tap.events.length, 2);
  }
 }
 // 模拟实际网盘原画，播放后才开启字幕，必须可以从现有 Range 缓存回放。
 const pan = gateway + '/spider/test/proxy/baidu/';
 for (const file of ['sample.mkv', 'ass.mkv']) {
   const raw = pan + file;
   const target = encodeURIComponent(raw);
   const meta = await (await fetch0('media_tracks?url=' + target)).json();
   const tracks = meta.subtitleTracks.map(t => ({ id: t.trackId, codec: t.codec }));
   assert.equal(tracks.length, 1);
   const data = fs.readFileSync(path.join(dir, file));
   let offset = 0;
   for (let part = 0; offset < data.length && part < 10; part++) {
     const stream = await fetch0('stream?url=' + target, { headers: { range: 'bytes=' + offset + '-' } });
     assert.equal(stream.status, 206);
     const received = Buffer.from(await stream.arrayBuffer());
     assert(received.length && received.equals(data.subarray(offset, offset + received.length)), '错误的媒体区间 ' + offset);
     offset += received.length;
   }
   assert.equal(offset, data.length);
   const before = panRequests;
   const postTap = action => fetch0('subtitle/tap/' + action + '?owner=media-test', {
     method: 'POST', headers: { 'content-type': 'application/json' },
     body: JSON.stringify({ url: raw, tracks, focus: tracks[0].id })
   });
   const started = await (await postTap('start')).json();
   assert(started.ok && started.replayed > 0);
   const cues = await (await fetch0('subtitle/tap/cues?url=' + target + '&track=' + tracks[0].id)).json();
   assert.equal(panRequests, before);
   assert.deepEqual(cues.events.map(ev => Buffer.from(ev.b64, 'base64').toString()), ['Episode 1', 'Second line']);
   assert.deepEqual(cues.events.map(ev => ev.end - ev.ms), [1300, 1800]);
   assert((await postTap('stop')).ok);
   console.log(file, 'cached subtitle playback with correct durations, no extra media requests');
   const embedded = await fetch0('subtitle/embed?url=' + target + '&track=' + tracks[0].id);
   const batch = (await embedded.text()).trim().split('\n').map(s => JSON.parse(s));
   assert.equal(batch.at(-1).type, 'done', batch.at(-1).error);
   assert.deepEqual(batch.filter(e => e.type === 'blocks').flatMap(e => e.blocks.map(b => b.text)), ['Episode 1', 'Second line']);
 }
 // 选轨必须在后端原画、缓存和普通直连上都生效，并保持原始缓存不变。
 const inspector = require('../lib/media-inspector');
 for (const file of ['sample.mkv', 'mixed.mp4']) {
   const original = fs.readFileSync(path.join(dir, file));
   const swap = file.endsWith('mkv') ? inspector.swapMkvAudioTrack : inspector.swapMp4AudioTrack;
   const selected = swap(original, 1);
   assert(!selected.equals(original), '测试文件缺少第二音轨');
   assert.equal(selected.length, original.length);
   const raw = encodeURIComponent(pan + file);
   const direct = encodeURIComponent(backend + '/' + file);
   for (const [source, index] of [[raw, 1], [raw, 1], [raw, null], [direct, 1], [direct, null]]) {
     const route = 'stream?url=' + source + (index == null ? '' : '&audio_track=' + index);
     const response = await fetch0(route, { headers: { range: 'bytes=0-' } });
     const data = Buffer.from(await response.arrayBuffer());
     const expected = index == null ? original : selected;
     assert.equal(response.status, 206);
     assert.equal(data.length, Number(response.headers.get('content-length')));
     assert(data.length >= 256 * 1024);
     assert(data.equals(expected.subarray(0, data.length)), '音轨文件头错误或响应错序');
   }
   fs.writeFileSync(path.join(dir, 'swapped-' + file), selected);
   const meta = await (await fetch0('media_tracks?url=' + encodeURIComponent(pan + 'swapped-' + file))).json();
   assert.equal(meta.audioTracks[0].codec, 'AAC');
   assert.equal(meta.audioTracks[1].codec, 'AC3');
   make('-i', 'swapped-' + file, '-map', '0:a:0', '-t', '1', '-f', 'null', '-');
   console.log(file, 'selected AAC and kept original on raw, cached and direct media');
 }
 const hls = await(await fetch0('stream?url=' + url('m3u8'))).text();
 console.log('HLS rewritten', hls.includes('/api/stream?')); assert(hls.includes('/api/stream?'));
 // 解码选中的第二条音轨，校验 PCM 与本机直接解码的字节完全相同。
 const selectedAudio = await fetch0('audio_pcm?track=1&rate=2&url=' + encodeURIComponent(pan + 'sample.mkv'));
 const pcm = Buffer.from(await selectedAudio.arrayBuffer());
 const expected = cp.execFileSync(ff, ['-v', 'error', '-nostdin', '-i', 'sample.mkv', '-map', '0:a:1',
   '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
   { cwd: dir, windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
 assert(pcm.length && pcm.equals(expected), '本地解码未返回所选音轨');
 console.log('PCM track=1 rate=2 matches FFmpeg', pcm.length, 'bytes');
 for (const ss of [0, 2]) {
  const audioUrl = ss ? encodeURIComponent(pan + 'sample.mkv') : url('mkv');
  const r = await fetch0('audio_pcm?ss=' + ss + '&url=' + audioUrl);
  const audio = Buffer.from(await r.arrayBuffer());
  console.log('PCM', ss, r.status, r.headers.get('content-type'), audio.length, 'bytes'); assert(audio.length >= (4.8 - ss) * 192000); assert(audio.some(b => b !== 0));
 }
} finally { gw.stopServer(); }
make('-f','lavfi','-i','testsrc2=size=512x288:rate=24:duration=152',
 '-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=48000:duration=152',
 '-c:v','libx264','-preset','ultrafast','-threads','3','-g','48','-c:a','aac','-movflags','+faststart','seek-long.mp4');
const {episodeOffset}=require('../main/gateway/episode-index');
for (const [name,seconds] of [['seek-long.mp4',55],['long.mkv',500]]) {
  const data=fs.readFileSync(path.join(dir,name));
  const read=(start,size)=>data.subarray(start,start+size);
  const offset=await episodeOffset(read(0,2097152),data.length,seconds,read);
  assert(offset>6*1048576 && offset<10*1048576, '未找到关键帧 '+name);
  console.log('PASS episode seek index',name,seconds,offset);
}
cp.execFileSync(process.execPath,[path.resolve(__dirname,'seek-delay.cjs'),path.join(dir,'seek-long.mp4')],{
  env:{...process.env,TVBOX_WIN_BACKEND_PORT:'',TVBOX_WIN_PORT:''},stdio:'inherit',windowsHide:true,timeout:25000
});
for (const name of ['sample.mp4','sample.m3u8']) {
 cp.execFileSync(process.execPath,[path.resolve(__dirname,'native.cjs'),path.join(dir,name)],{
  env:{...process.env,TVBOX_WIN_BACKEND_PORT:'',TVBOX_WIN_PORT:''},stdio:'inherit',windowsHide:true,timeout:18000
 });
}
// 模拟夸克原画 89 秒、约 4 MiB、索引在文件尾的 MP4 短集。
make('-f','lavfi','-i','testsrc2=size=256x144:rate=12:duration=89',
 '-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=48000:duration=89',
 '-c:v','libx264','-preset','ultrafast','-threads','2','-g','24','-b:v','384k','-c:a','aac','episode.mp4');
make('-i','episode.mp4','-c','copy','-f','hls','-hls_time','2','-hls_list_size','0',
  '-hls_segment_filename','paced_%02d.ts','paced.m3u8');
make('-stream_loop','2','-i','episode.mp4','-c','copy','-f','hls','-hls_time','2','-hls_list_size','0',
  '-hls_segment_filename','early_%03d.ts','early.m3u8');
const qualityEnv={...process.env,TVBOX_TEST_HLS:dir};
delete qualityEnv.ELECTRON_RUN_AS_NODE;
cp.execFileSync(require('electron'),[path.resolve(__dirname,'quality.cjs')],{
  env:qualityEnv,stdio:'inherit',windowsHide:true,timeout:165000
});
cp.execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/smoke.js')], {
 env: { ...process.env, Path: path.dirname(ff) + path.delimiter + process.env.PATH,
   TVBOX_TEST_NEXT: path.join(dir, 'episode.mp4'),
   TVBOX_TEST_NATIVE: path.join(dir, 'sample.mkv'), TVBOX_TEST_MEDIA: path.join(dir, 'sample.mp4'), TVBOX_TEST_MKV: path.join(dir, 'long.mkv') },
 stdio: 'inherit', windowsHide: true, timeout: 105000
});
})().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => {
 origin.closeAllConnections(); origin.close();
 if (path.dirname(dir) === path.resolve(os.tmpdir()) && /^tvbox-media-[a-zA-Z0-9]{6}$/.test(path.basename(dir)))fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
