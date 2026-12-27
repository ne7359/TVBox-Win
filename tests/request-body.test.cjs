const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');

process.env.TVBOX_PRELOAD_AUTOSTART = '0';
process.env.TVBOX_OUTBOUND_PROXY = 'off';
const { setupOutbound } = require('../lib/proxy-preload');
const { network } = require('../lib/network-paths');
const { httpRequest } = require('../lib/sources/http');

test('Mihomo TUN 接管域名，首字节超过两秒仍能完成请求', async t=>{
  t.mock.method(network,'inspect',()=>({
    interfaces:[{address:'10.85.0.1',family:4,pointToPoint:true,cidr:'10.85.0.1/30'},{address:'192.0.2.11',family:4}],
    servers:['10.85.0.2']
  }));
  network.nextCheck = 0;
  const server = http.createServer((req,res)=>setTimeout(()=>res.end(req.headers.host),2200));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const agent = new http.Agent({keepAlive:false});
  t.after(()=>{
    network.nextCheck = 0;
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  let attempts = 0;
  agent.createConnection = opts=>{
    attempts++;
    assert.equal(opts.localAddress,undefined);
    assert.equal(opts.lookup,undefined);
    return net.connect(server.address().port,'127.0.0.1');
  };
  setupOutbound();
  const [res] = await once(http.get('http://slow.example/',{agent,timeout:5000}),'response');
  let body = '';
  for await (const chunk of res) body += chunk;
  assert.equal(body,'slow.example');
  assert.equal(attempts,1);
});

test('TUN 探测超时、备用网卡 DNS 失败后，继续到下一张网卡并复用成功路径', {timeout:8000}, async t=>{
  const addresses = ['192.0.2.11','192.0.2.12','192.0.2.13'];
  t.mock.method(network,'inspect',()=>({
    interfaces:[{address:'10.9.0.1',family:4,pointToPoint:true,cidr:'10.9.0.1/30'},
      ...addresses.map(address=>({address,family:4}))], servers:['10.9.0.2']
  }));
  network.nextCheck = 0;
  const attempts = [];
  const server = http.createServer((req,res)=>{
    if (attempts.length > 1) res.end('homepage');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const agent = new http.Agent({keepAlive:false});
  agent.createConnection = opts=>{
    attempts.push(opts.localAddress || 'system');
    if (opts.localAddress===addresses[0]) {
      return net.connect({host:'no-dns.example',port:server.address().port,family:4,
        lookup:(_host,_opts,cb)=>process.nextTick(cb,Object.assign(Error('DNS'),{code:'ENOTFOUND'}))});
    }
    return net.connect(server.address().port,'127.0.0.1');
  };
  t.after(()=>{
    network.nextCheck = 0;
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  setupOutbound();
  const read = () => new Promise((resolve,reject)=>{
    const request = http.get('http://rotating.example/',{agent},res=>{
      let body = '';
      res.on('data',chunk=>{ body+=chunk; });
      res.once('end',()=>resolve(body));
    });
    const sockets = [];
    request.on('socket',socket=>{
      sockets.push(socket);
      // 和引擎 HTTP 客户端相同，任一已经交付的 socket 报错即取消整个请求。
      socket.on('error',error=>{request.destroy(error);reject(error);});
    });
    request.once('error',reject);
    request.once('response',res=>assert.deepEqual(sockets,[res.socket]));
  });
  assert.equal(await read(),'homepage');
  assert.equal(network.tunnel,true);
  assert.deepEqual(attempts,['system',addresses[0],addresses[1]]);
  assert.equal(await read(),'homepage');
  assert.equal(attempts[3],addresses[1]);
});

test('延后交付 socket 仍遵守 setTimeout，切换中主动取消不会重试', {timeout:3000}, async t=>{
  t.mock.method(network,'inspect',()=>({interfaces:['192.0.2.21','192.0.2.22']
    .map(address=>({address,family:4})),servers:[]}));
  network.nextCheck = 0;
  const ctl = new AbortController();
  let calls = 0;
  const server = http.createServer(()=>{
    if (++calls===2) ctl.abort();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const agent = new http.Agent({keepAlive:false});
  agent.createConnection = ()=>net.connect(server.address().port,'127.0.0.1');
  t.after(()=>{
    network.nextCheck = 0;
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  setupOutbound();
  const request = http.get('http://cancel.example/',{agent,signal:ctl.signal});
  request.setTimeout(100);
  const [error] = await once(request,'error');
  assert.equal(error.code,'ABORT_ERR');
  assert.equal(calls,2);
});

test('后端 GET 的超时、拒绝响应与恢复只交付一次，POST 的 403 不重放', async t=>{
  const addresses = ['192.0.2.15','192.0.2.16'];
  t.mock.method(network,'inspect',()=>({interfaces:addresses.map(address=>({address,family:4})),servers:[]}));
  network.nextCheck = 0;
  const attempts = [];
  const server = http.createServer((req,res)=>{
    if (req.method==='POST') return res.writeHead(403).end('no');
    if (attempts.length===1) return;
    if (attempts.length===2) return res.writeHead(503).end('try again');
    res.end('ok');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const agent = new http.Agent({keepAlive:false});
  agent.createConnection = opts=>{
    attempts.push(opts.localAddress || 'system');
    return net.connect(server.address().port,'127.0.0.1');
  };
  t.after(()=>{
    network.nextCheck=0;
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  setupOutbound();
  let count = 0;
  const send = method=>new Promise((resolve,reject)=>{
    const request = http.request('http://site.example/data',{agent,method,timeout:140},res=>{
      count++;
      res.resume();
      res.on('end',()=>resolve(res.statusCode));
    });
    request.on('error',reject);
    request.on('timeout',()=>request.destroy(Error('timeout')));
    request.end();
  });
  assert.equal(await send('GET'),200);
  assert.deepEqual(attempts,['system',...addresses]);
  assert.equal(await send('POST'),403);
  assert.equal(attempts.length,4);
  assert.equal(count,2);
});

test('显式可重试 POST 首路超时后换网卡并重放正文，普通 POST 保持不重放', {timeout:5000}, async t=>{
  const addresses = ['192.0.2.31','192.0.2.32'];
  t.mock.method(network,'inspect',()=>({
    interfaces:addresses.map(address=>({address,family:4})),servers:[]
  }));
  network.nextCheck = 0;
  const attempts = [], bodies = [];
  const stall = http.createServer(req=>req.resume());
  const good = http.createServer(async(req,res)=>{
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString('utf8'));
    res.end('ok');
  });
  stall.listen(0,'127.0.0.1');
  good.listen(0,'127.0.0.1');
  await Promise.all([once(stall,'listening'),once(good,'listening')]);
  const agent = new http.Agent({keepAlive:false});
  agent.createConnection = opts=>{
    const route = opts.localAddress || 'system';
    attempts.push(route);
    return net.connect(route==='system' ? stall.address().port : good.address().port,'127.0.0.1');
  };
  t.after(()=>{
    network.nextCheck = 0;
    agent.destroy();
    stall.closeAllConnections(); stall.close();
    good.closeAllConnections(); good.close();
  });
  setupOutbound();
  const body = JSON.stringify({id:'只读取链'});
  const sendOpts = extra=>({
    method:'POST', headers:{'content-type':'application/json'}, body, agent, timeout:140, ...extra
  });
  const ok = await httpRequest('http://retry-post.example/link',sendOpts({retryOnTimeout:true}));
  assert.equal(ok.statusCode,200);
  assert.equal(Buffer.from(ok.body).toString('utf8'),'ok');
  assert.deepEqual(attempts,['system',addresses[0]]);
  assert.deepEqual(bodies,[body]);

  attempts.length = 0;
  bodies.length = 0;
  await assert.rejects(httpRequest('http://plain-post.example/write',sendOpts({})),/请求超时|超时/);
  assert.deepEqual(attempts,['system']);
  assert.deepEqual(bodies,[]);
});

test('仅夸克 HTTPS 分享凭证查询可在超时和连续断连时换路，转存及其他域名超时不重放', {timeout:5000}, async t=>{
  const addresses = ['192.0.2.41', '192.0.2.42'];
  t.mock.method(network, 'inspect', ()=>({
    interfaces:addresses.map(address=>({address, family:4})), servers:[]
  }));
  if (network.readRoutes) t.mock.method(network, 'readRoutes', async()=>new Set());
  network.nextCheck = 0;
  const host = 'drive.quark.cn';
  const prefix = '/1/clouddrive/share/sharepage/';
  const path = prefix + 'token?pr=ucpro&fr=pc';
  const body = JSON.stringify({pwd_id:'示例文件', passcode:''});
  const attempts = [], received = [];
  let disconnects = 0;
  const server = http.createServer(async (req,res)=>{
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([req.method,req.headers.host,req.url,Buffer.concat(chunks).toString('utf8')]);
    if (received.length <= disconnects) return req.socket.destroy();
    if (received.length > 1) res.end('ok');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  // 请求仍由原生 HTTPS 模块构造，两个 Agent 均只建立到本地测试端口的明文连接。
  const secure = new https.Agent({keepAlive:false}), plain = new http.Agent({keepAlive:false});
  secure.createConnection = plain.createConnection = opts=>{
    attempts.push(opts.localAddress || 'system');
    return net.connect(server.address().port, '127.0.0.1');
  };
  t.after(()=>{
    network.nextCheck = 0;
    secure.destroy();
    plain.destroy();
    server.closeAllConnections();
    server.close();
  });
  setupOutbound();
  function post(mod, hostname, route, asUrl=false) {
    network.preferred.delete(hostname);
    attempts.length = received.length = 0;
    const options = { method:'POST', agent:mod===https ? secure : plain, timeout:200,
      headers:{'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body)} };
    const args = asUrl ? [new URL('https://' + hostname + route), options] : [{...options, hostname, path:route}];
    return new Promise((resolve,reject)=>{
      const req = mod.request(...args, res=>{
        res.resume();
        res.once('end',()=>resolve(res.statusCode));
      });
      req.once('error',reject);
      req.once('timeout',()=>req.destroy(Error('POST timeout')));
      req.write(body.slice(0,5));
      req.end(Buffer.from(body.slice(5)));
    });
  }

  assert.equal(await post(https,host,path),200);
  assert.deepEqual(attempts,['system',addresses[0]]);
  assert.deepEqual(received,Array(2).fill(['POST',host,path,body]));

  // 普通 POST 允许一次快速断连重试。连续两次断连验证只读接口可继续换路。
  disconnects = 2;
  assert.equal(await post(https,host,path,true),200);
  assert.deepEqual(attempts,['system',...addresses]);
  assert.deepEqual(received,Array(3).fill(['POST',host,path,body]));

  disconnects = 0;
  for (const [mod, hostname, route] of [
    [https,host,prefix+'save?pr=ucpro&fr=pc'], [https,host,prefix+'token/extra'],
    [https,host+'.example',path], [http,host,path]
  ]) {
    await assert.rejects(post(mod,hostname,route), /POST timeout/);
    assert.deepEqual(attempts,['system']);
    assert.deepEqual(received,[['POST',hostname,route,body]]);
  }
});

test('媒体探测启用网络适配后，详情和播放 POST 的正文、编码及回调保持不变', async t => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks).toString());
    if (req.url === '/retry' && received.filter(s => s === '片头和片尾').length === 1) {
      req.socket.destroy();
      return;
    }
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: false });
  // 覆盖普通地址的重试分支，所有请求都仅连接到测试进程的随机回环端口。
  agent.createConnection = () => net.connect(port, '127.0.0.1');
  t.mock.method(os, 'networkInterfaces', () => ({
    Ethernet: [{ address: '192.0.2.1', family: 'IPv4', internal: false }]
  }));
  t.after(() => {
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  let endCallbacks = 0, writeCallbacks = 0;
  function send(host, route, data, prefix = '') {
    const url = 'http://' + host + ':' + port + route;
    const headers = { 'content-length': Buffer.byteLength(prefix) + Buffer.byteLength(data) };
    return new Promise((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers, agent, timeout: 1500 }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('timeout', () => req.destroy(new Error('请求体未送达')));
      req.on('error', reject);
      if (prefix) req.write(prefix, () => writeCallbacks++);
      req.end(data, 'utf8', () => endCallbacks++);
    });
  }
  const body = JSON.stringify({ id: '测试中文第2集' });
  const direct = () => send('127.0.0.1', '/spider/demo/detail', Buffer.from(body));
  assert.equal(await direct(), 200);
  setupOutbound();
  assert.equal(await direct(), 200);
  assert.equal(await send('media.invalid', '/play', body), 200);
  setupOutbound();
  assert.equal(await send('media.invalid', '/retry', '和片尾', '片头'), 200);
  assert.deepEqual(received, [body, body, body, '片头和片尾', '片头和片尾']);
  assert.equal(writeCallbacks, 1);
  assert.equal(endCallbacks, 4);
});
