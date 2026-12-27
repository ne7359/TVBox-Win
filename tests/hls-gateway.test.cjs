'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { fetch, listen, base } = require('./pipe-fixture.cjs');
const transport = require('../lib/transport');
const { network, NetworkPaths, external, tunnelAddresses } = require('../lib/network-paths');
const { needsGateway, nativeHlsPlan, requestStream } = require('../main/gateway/outbound');
const { handleStreamProxy } = require('../main/gateway/proxy');
const a = '192.0.2.11', b = '192.0.2.12';
const snapshot = () => ({ interfaces:[a,b].map(address=>({address,family:4})), servers:['198.18.0.2'] });
process.env.TVBOX_OUTBOUND_PROXY = 'off';

test('TUN DNS 保留系统、已配置代理和非隧道网卡，遵守 NO_PROXY', t=>{
  const { TVBOX_OUTBOUND_PROXY, NO_PROXY } = process.env;
  t.after(()=>{
    process.env.TVBOX_OUTBOUND_PROXY = TVBOX_OUTBOUND_PROXY;
    if (NO_PROXY === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = NO_PROXY;
  });
  process.env.TVBOX_OUTBOUND_PROXY = 'http://127.0.0.1:7898';
  process.env.NO_PROXY = 'direct.example';
  const state = snapshot();
  state.interfaces.push({address:'198.18.0.1',family:4,pointToPoint:true,cidr:'198.18.0.1/30'});
  let now = 0;
  const p = new NetworkPaths({inspect:()=>state,now:()=>now});
  const kinds = host => p.plan(host).map(r=>r.kind);
  assert.deepEqual(kinds('media.example'),['system','proxy','interface','interface']);
  assert.equal(p.tunnel,true);
  assert.deepEqual(kinds('direct.example'),['system','interface','interface']);
  assert.deepEqual(p.plan('direct.example')[1].servers,[]);
  assert.deepEqual(kinds('198.18.0.3'),['system']);
  assert.deepEqual(kinds('203.0.113.1'),['system','proxy','interface','interface']);
  state.interfaces.pop();
  now += 3100;
  assert.deepEqual(kinds('media.example'),['system','proxy','interface','interface']);
  assert.equal(p.tunnel,false);
});

test('按实际前缀识别跨 /24 的自定义 DNS 和 IPv6，排除普通 LAN 和子网外地址',()=>{
  for (const [cidr,server,expected] of [
    ['10.72.0.1/20','10.72.12.4',true], ['10.72.0.1/30','10.72.0.9',false],
    ['fd12:ac::1/64','fd12:ac::53',true], ['fd12:ac::1/64','fd12:ad::53',false]
  ]) {
    const address = cidr.split('/')[0];
    const nic = {address,cidr,family:address.includes(':')?6:4,pointToPoint:true};
    const state = {interfaces:[...snapshot().interfaces,nic],servers:[server]};
    const plan = ()=>new NetworkPaths({inspect:()=>state}).plan('tv.example');
    assert.equal(plan().length,expected ? 3 : 4);
    nic.pointToPoint=false;
    assert.equal(plan().length,4);
  }
});

test('虚拟网卡需赢得默认路由或同时接管两条半网路由',async()=>{
  const vpn = {index:5,virtual:true,cost:20,prefix:'0.0.0.0/0',addresses:[b]};
  const lan = {...vpn,index:3,virtual:false,cost:10,addresses:[a]};
  const half = {...vpn,prefix:'0.0.0.0/1'};
  assert.deepEqual([...tunnelAddresses([vpn,lan,half])],[]);
  assert.deepEqual([...tunnelAddresses([lan,{...vpn,cost:1}])],[b]);
  const routes = [lan,half,{...vpn,prefix:'128.0.0.0/1'}];
  const state = snapshot();
  state.servers = ['9.9.9.9'];
  let now = 100;
  const p = new NetworkPaths({inspect:()=>state,now:()=>now,readRoutes:async()=>tunnelAddresses(routes)});
  const plan = ()=>p.plan('tv.example').map(r=>r.id);
  assert.deepEqual(plan(),['system',a,b]);
  await p.pendingRoutes;
  assert.deepEqual(plan(),['system',a]);
  assert.equal(p.tunnel,true);
  routes.pop();
  now += 61000;
  plan();
  await p.pendingRoutes;
  assert.deepEqual(plan(),['system',a,b]);
  now += 61000;
  routes.push(vpn);
  vpn.cost=1;
  plan();
  state.servers=[];
  now += 3100;
  plan();
  await p.pendingRoutes;
  assert.deepEqual(plan(),['system',a,b]);
});

test('按实时网卡、DNS、代理变化重建候选，去重并隔离本地地址', () => {
  let now = 0;
  const data = snapshot();
  data.interfaces.push({address:a,family:4},{address:'198.18.1.1',family:4},{address:'2001:db8::1',family:6});
  const p = new NetworkPaths({ now:()=>now, inspect:()=>data });
  const host = 'new.example';
  const paths = p.plan(host);
  assert.deepEqual(paths.map(r=>r.id),['system',a,b,'2001:db8::1']);
  for (const local of ['127.0.0.1','localhost','[::1]','[::ffff:127.0.0.1]','192.168.1.1','10.0.0.1','router.local']) {
    assert.equal(external(local),false);
    assert.equal(p.plan(local).length,1);
  }
  assert.deepEqual(p.plan('203.0.113.2').map(r=>r.id),['system',a,b]);
  p.accept(host,paths[2],'@group');
  assert.equal(p.plan(host)[0].id,b);
  assert.equal(p.plan('different.example','@group')[0].id,b);
  assert.equal(p.plan('different.example')[0].id,'system');
  p.reject('broken.example',paths[0],null,true);
  assert.deepEqual(p.plan('broken.example').map(r=>r.id),[a,b,'2001:db8::1','system']);
  now += 300001;
  assert.equal(p.plan(host)[0].id,'system');
  p.accept(host,paths[1]);
  now += 3100;
  data.servers = ['192.0.2.53'];
  assert.equal(p.plan(host)[0].id,'system');
  data.interfaces = [];
  now += 3100;
  assert.deepEqual(p.plan(host).map(r=>r.id),['system']);
});

test('使用已配置的 HTTP 代理建立隧道，遵守 NO_PROXY 和禁用设置', async t=>{
  const old = process.env.NO_PROXY;
  const proxy = http.createServer();
  const tunnels = [];
  proxy.on('connect',(req,socket)=>{
    tunnels.push(req.url);
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    socket.once('data',()=>socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'));
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>{
    proxy.close();
    process.env.TVBOX_OUTBOUND_PROXY = 'off';
    if (old===undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = old;
  });
  const address = 'http://127.0.0.1:'+proxy.address().port;
  const p = new NetworkPaths({inspect:snapshot});
  p.manual = address;
  assert.equal(p.plan('test.example').length,3);
  process.env.TVBOX_OUTBOUND_PROXY = address;
  process.env.NO_PROXY = 'skip.example';
  p.nextCheck = 0;
  const paths = p.plan('test.example');
  assert.deepEqual(paths.map(r=>r.kind),['system','proxy','interface','interface']);
  assert.equal(p.plan('media.skip.example').length,3);
  const req = http.get('http://test.example/video',p.options(paths[1],false));
  const [response] = await once(req,'response');
  response.resume();
  await once(response,'end');
  assert.equal(response.statusCode,200);
  assert.deepEqual(tunnels,['test.example:80']);
});

test('绑定网卡保留原域名，合并并发 DNS，失败后重新解析', async () => {
  let calls = 0;
  const p = new NetworkPaths({inspect:snapshot,resolve:async(host,route)=>{
    assert.equal(host,'media.example');
    assert.equal(route.address,a);
    calls++;
    return [{address:'203.0.113.2',ttl:50}];
  }});
  const route = p.plan('media.example')[1];
  const opts = p.options(route,true);
  assert.equal(opts.localAddress,a);
  const lookup = () => new Promise((resolve,reject)=>opts.lookup('media.example',{},(err,ip)=>err?reject(err):resolve(ip)));
  assert.deepEqual(await Promise.all([lookup(),lookup()]),['203.0.113.2','203.0.113.2']);
  assert.equal(calls,1);
  p.reject('media.example',route);
  await lookup();
  assert.equal(calls,2);
});

// 测试中的外部目标全都进入第二条应用管道。保留实际的请求、取消、响应流和重写逻辑。
async function fixture(t, serve) {
  const calls = [];
  const cdn = http.createServer((req,res)=>serve(req,res));
  const origin = await listen(cdn);
  const gateway = http.createServer((req,res)=>{
    const params = new URL(req.url,base).searchParams;
    handleStreamProxy(req,res,params.get('url'),params.get('headers'));
  });
  await listen(gateway, base);
  const request = transport.request;
  t.mock.method(network,'inspect',()=>{
    const state = snapshot();
    state.interfaces[0].pointToPoint = true;
    state.servers = ['9.9.9.9'];
    return state;
  });
  if (network.readRoutes) t.mock.method(network,'readRoutes',async()=>new Set());
  network.fingerprint = '';
  network.nextCheck = 0;
  t.mock.method(transport,'request',(url,options,cb)=>{
    if (transport.socketPath(url)) return request(url,options,cb);
    const target = new URL(url);
    const via = options.localAddress || 'system';
    calls.push([target.host,target.pathname,via]);
    return request(origin+target.pathname+target.search,{...options,headers:{...options.headers,via}},cb);
  });
  t.after(()=>{
    for (const server of [gateway,cdn]) { server.closeAllConnections(); server.close(); }
  });
  return {calls, get:(url,options)=>fetch(base+'/api/stream?url='+encodeURIComponent(url),options)};
}

test('悦悦秒播的内部清单按 HLS 重写，网关携带播放请求头跟随分片 302 到 CDN', {timeout:5000}, async t=>{
  const route = '/spider/wexYueYue/3/proxy/yueyue/';
  const playlist = route+'m3u8?domain=test&path=list&type=wexfnw.m3u8';
  const segment = route+'0?domain=test&path=segment&type=ts';
  const cdn = '/video/0.ts?part=0&session=test';
  const headers = {'User-Agent':'Mozi',Accept:'*/*',Badci:'test-marker'};
  const seen = [];
  const {calls} = await fixture(t,(req,res)=>{
    seen.push([req.url,req.headers['user-agent'],req.headers.badci]);
    if (req.url===playlist) return res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'})
      .end('#EXTM3U\n#EXTINF:4,\n'+transport.ENGINE+segment+'\n#EXT-X-ENDLIST\n');
    if (req.url===segment) return res.writeHead(302,{Location:'http://cdn.example'+cdn}).end();
    if (req.url===cdn) return res.writeHead(200,{'Content-Type':'video/mp2t'}).end('segment bytes');
    res.writeHead(404).end();
  });
  const params = new URLSearchParams({url:transport.ENGINE+playlist,headers:JSON.stringify(headers),hls:'playlist'});
  const body = await (await fetch(base+'/api/stream?'+params)).text();
  const part = body.split('\n')[2];
  assert.match(part,/^\/api\/stream\?/);
  const rewritten = new URL(part,base).searchParams;
  assert.equal(rewritten.get('url'),transport.ENGINE+segment);
  assert.equal(rewritten.get('hls'),'asset');
  const media = await fetch(base+part);
  assert.equal(media.status,200);
  assert.equal(await media.text(),'segment bytes');
  assert.deepEqual(calls,[['cdn.example','/video/0.ts','system']]);
  assert.deepEqual(seen,[playlist,segment,cdn].map(path=>[path,headers['User-Agent'],headers.Badci]));
});

test('只有内置悦悦清单能转发验证标记，其他 403 不冒充站点验证', async t=>{
  const path = '/spider/wexYueYue/3/proxy/yueyue/m3u8';
  const marker = 'YUEYUE_VERIFICATION_REQUIRED';
  const name = 'X-TVBox-Playback-Error';
  const {get} = await fixture(t,(req,res)=>{
    res.writeHead(403, req.url.endsWith('?ordinary') ? {} : {[name]:marker}).end('denied');
  });
  for (const [url,expected] of [[transport.ENGINE+path,marker],[transport.ENGINE+path+'?ordinary',null],
      [transport.ENGINE+'/spider/other/3/proxy/yueyue/m3u8',null],['http://cdn.example'+path,null]]) {
    const response = await get(url);
    assert.equal(response.status,403);
    assert.equal(response.headers.get(name),expected);
    assert.equal(await response.text(),'denied');
  }
});

test('未见过的域名从 403 和无效清单恢复，子清单、密钥和跨域分片复用并切换路径', {timeout:5000}, async t=>{
  const { calls,get } = await fixture(t,(req,res)=>{
    const via = req.headers.via;
    if (req.url==='/master.m3u8') {
      if (via==='system') return res.writeHead(403).end('<html>blocked</html>');
      if (via===a) return res.end('<html>not a playlist</html>');
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500\nvariant\n');
    }
    if (req.url==='/variant') return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key"\n#EXTINF:1,\nhttps://cdn.example/video.ts');
    if (req.url==='/key') return res.end('test-key');
    if (via===b) return res.socket.destroy();
    if (via==='system') return res.writeHead(503).end();
    res.end('working segment');
  });
  assert.equal(needsGateway('media.example'),true);
  const master = await (await get('https://media.example/master.m3u8')).text();
  const variant = await (await fetch(base+master.split('\n')[2])).text();
  const key = variant.match(/URI="([^"]+)"/)[1];
  assert.equal(await (await fetch(base+key)).text(),'test-key');
  const part = variant.split('\n')[3];
  for (let i=0;i<2;i++) assert.equal(await (await fetch(base+part)).text(),'working segment');
  assert.deepEqual(calls.map(c=>c[2]),['system',a,b,b,b,b,'system',a,a]);
  assert.equal(calls[4][0],'keys.example');
  assert.equal(calls[5][0],'cdn.example');
});

test('大清单协商压缩后仍能正确重写，视频片段不发送清单压缩头', {timeout:5000},async t=>{
  const {gzipSync}=require('node:zlib');
  await fixture(t,(req,res)=>{
    if(req.url==='/list.m3u8'){
      assert.match(req.headers['accept-encoding'],/gzip/);
      return res.writeHead(200,{'content-encoding':'gzip','content-type':'application/vnd.apple.mpegurl'})
        .end(gzipSync('#EXTM3U\n#EXTINF:4,\nclip.ts\n#EXT-X-ENDLIST\n'));
    }
    assert.equal(req.headers['accept-encoding'],undefined);
    res.end('media');
  });
  const url=base+'/api/stream?url='+encodeURIComponent('https://compressed.example/list.m3u8')+'&hls=playlist';
  const body=await (await fetch(url)).text();
  assert.match(body,/^#EXTM3U/);
  assert.equal(await (await fetch(base+body.split('\n')[2])).text(),'media');
});

test('正常路径不做额外探测，404 不重复，所有路径失败后原样返回最后状态', {timeout:5000},async t=>{
  const {calls,get} = await fixture(t,(req,res)=>{
    if (req.url==='/good') return res.end('ok');
    if (req.url==='/gone') return res.writeHead(404).end('gone');
    res.writeHead(403).end('denied');
  });
  assert.equal(await (await get('https://new.example/good')).text(),'ok');
  assert.equal((await get('https://new.example/gone')).status,404);
  const failed = await get('https://new.example/bad.m3u8');
  assert.equal(failed.status,403);
  assert.equal(await failed.text(),'denied');
  assert.deepEqual(calls.map(c=>c[2]),['system','system','system',a,b]);
});

test('等待响应超时后继续尝试，主动取消时立即停止', {timeout:5000}, async t=>{
  const {calls} = await fixture(t,(req,res)=>{
    if (req.headers.via===a) res.end('ok');
  });
  const start = signal=>requestStream(new URL('https://wait.example/slow'),{timeout:100,signal},{});
  const result = await start(new AbortController().signal);
  result.response.resume();
  await once(result.response,'end');
  assert.deepEqual(calls.map(c=>c[2]),['system',a]);
  const ctl = new AbortController();
  const pending = requestStream(new URL('https://cancel.example/stop'),{timeout:500,signal:ctl.signal},{});
  setTimeout(()=>ctl.abort(),30);
  await assert.rejects(pending);
  assert.deepEqual(calls.map(c=>c[2]),['system',a,'system']);
});

test('nativeHlsPlan：TUN 先试 libmpv、代理传给 mpv、网卡路留网关', () => {
  const plan = nativeHlsPlan('media.example');
  // 本机测试环境带 TUN 虚拟 DNS：不再一律网关，先试原生、失败回退
  assert.equal(plan.mode, 'native');
  assert.equal(nativeHlsPlan('localhost').mode, 'native');
});
