'use strict';
// 同一份策略供桌面网关和独立后端使用。只查本机配置，不扫描代理端口或请求测试站。
const os = require('node:os');
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { readSystemProxy } = require('./system-proxy');
const { execFile } = require('node:child_process');
const path = require('node:path');
const nativeRequest = http.request;
const managed = Symbol('tvbox network path');
const system = { id: 'system', kind: 'system' };
const benchmark = ip => /^198\.(18|19)\./.test(ip); // RFC 2544，常用作 TUN 虚拟地址
const local = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',3]]) {
  local.addSubnet(ip,bits);
}
for (const [ip,bits] of [['::',128],['::1',128],['fc00::',7],['fe80::',10],['ff00::',8]]) {
  local.addSubnet(ip,bits,'ipv6');
}
function external(host) {
  if (!host) return false;
  const ip = host.replace(/^\[|\]$/g,'');
  const family = net.isIP(ip);
  if (family) return !local.check(ip, family === 6 ? 'ipv6' : 'ipv4');
  return host.includes('.') && !/(^|\.)(localhost|local|internal|lan|home\.arpa)\.?$/i.test(host);
}
function configuredProxies(manual) {
  const value = (process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  if (/^(off|none|0)$/i.test(value)) return [];
  const addresses = new Set();
  for (const entry of [value, manual]) {
    if (!entry) continue;
    try {
      const u = new URL(entry);
      if (u.protocol === 'http:' && !u.username && !u.password) addresses.add(u.origin);
    } catch {}
  }
  return [...addresses];
}
function proxyAgent(proxy, secure) {
  const agent = new (secure ? https : http).Agent({ keepAlive: true, maxFreeSockets: 8 });
  agent.createConnection = (options, cb) => {
    const host = options.host;
    const authority = (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + options.port;
    const req = nativeRequest(proxy, { method: 'CONNECT', path: authority, headers: { host: authority },
      agent: false, signal: AbortSignal.timeout(4500) });
    const failed = error => cb(Object.assign(new Error('代理连接失败', {cause:error}), {code:'EPROXY'}));
    req.once('error', failed);
    req.once('connect', (res, socket, head) => {
      req.removeListener('error', failed);
      req.on('error', () => {});
      if (res.statusCode !== 200) {
        socket.destroy();
        return failed(Error('CONNECT ' + res.statusCode));
      }
      if (head.length) socket.unshift(head);
      if (!secure) return cb(null,socket);
      const stream = tls.connect({ socket, servername: net.isIP(host) ? undefined : host,
        host, ALPNProtocols: ['http/1.1'] });
      cb(null, stream);
    });
    req.end();
  };
  return agent;
}

// 使用系统提供的同地址族 DNS，解析请求也绑定候选网卡。无可用解析时再交回系统。
async function resolveBound(host, route) {
  const { address, family, servers } = route;
  const resolver = new dns.promises.Resolver({ timeout: 1200, tries: 1 });
  const localServers = servers.filter(ip => net.isIP(ip) === family && !benchmark(ip));
  if (localServers.length) {
    try {
      resolver.setServers(localServers);
      if (family === 4) resolver.setLocalAddress(address);
      else resolver.setLocalAddress('0.0.0.0', address);
      const answers = await (family === 4 ? resolver.resolve4(host,{ttl:true}) : resolver.resolve6(host,{ttl:true}));
      const ips = answers.filter(a => external(a.address));
      if (ips.length) return ips;
    } catch {}
  }
  const answers = await dns.promises.lookup(host,{family,all:true});
  const ips = answers.filter(a => external(a.address));
  if (!ips.length) throw Object.assign(Error('没有可用的公网解析结果'), { code:'ENOTFOUND' });
  return ips;
}

// 无硬件地址的点对点接口可在第一次请求前判断。普通网卡使用网关
// 作为 DNS 很常见，不能仅凭同子网就接管选路。
function tunnelDns(nic, servers) {
  if (!nic.pointToPoint || !nic.cidr) return false;
  const [ip, bits] = nic.cidr.split('/');
  const family = net.isIP(ip);
  if (!family || !Number(bits)) return false;
  const type = family === 6 ? 'ipv6' : 'ipv4';
  const subnet = new net.BlockList();
  subnet.addSubnet(ip, Number(bits), type);
  return servers.some(s => net.isIP(s) === family && subnet.check(s,type));
}

// 比较活动路由的总跃点数，也支持 VPN 用两条 /1 覆盖默认路由。
function tunnelAddresses(rows) {
  const best = new Map();
  for (const row of rows) {
    if (!best.has(row.prefix) || row.cost < best.get(row.prefix).cost)
      best.set(row.prefix,row);
  }
  const addresses = new Set();
  for (const [full,low,high] of [['0.0.0.0/0','0.0.0.0/1','128.0.0.0/1'],['::/0','::/1','8000::/1']]) {
    const a = best.get(low), b = best.get(high);
    const route = a && b && a.index === b.index ? a : best.get(full);
    if (route?.virtual) for (const ip of route.addresses) addresses.add(ip);
  }
  return addresses;
}

// 仅查询本机活动路由。按接口索引关联，避免依赖网卡名称和命令行语言。
const query = `
$virtual = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and !$_.HardwareInterface } | ForEach-Object { $_.ifIndex })
$ips = Get-NetIPAddress
$routes = Get-NetRoute -PolicyStore ActiveStore -DestinationPrefix '0.0.0.0/0','0.0.0.0/1','128.0.0.0/1','::/0','::/1','8000::/1' -ErrorAction SilentlyContinue
$rows = foreach ($r in $routes) {
  @{prefix=$r.DestinationPrefix; index=$r.ifIndex; cost=([int]$r.RouteMetric + [int]$r.InterfaceMetric);
    virtual=($virtual -contains $r.ifIndex); addresses=@($ips | Where-Object { $_.ifIndex -eq $r.ifIndex } | ForEach-Object { $_.IPAddress })}
}
ConvertTo-Json -Compress -InputObject @($rows)
`;

function readTunnelRoutes() {
  const exe = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  return new Promise(resolve=>{
    execFile(exe,['-NoProfile','-NonInteractive','-Command',query],
      {windowsHide:true,timeout:8000},(err,output)=>{
        if (!err) {
          try { return resolve(tunnelAddresses(JSON.parse(output))); } catch {}
        }
        resolve(new Set());
      });
  });
}

function snapshot() {
  const interfaces = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const { address, internal, family, mac, cidr } of entries || []) {
      if (internal || /^(?:169\.254\.|fe80:|127\.|::1$|0\.0\.0\.0$)/i.test(address)) continue;
      interfaces.push({ address, family: family === 'IPv6' ? 6 : 4, cidr,
        pointToPoint: mac === '00:00:00:00:00:00' });
    }
  }
  return { interfaces, servers: dns.getServers() };
}
function remember(map, key, item) {
  map.delete(key);
  map.set(key, item);
  if (map.size > 512) map.delete(map.keys().next().value);
}
const NETWORK_MODES = ['smart', 'physical', 'system'];
function networkMode(value) {
  return NETWORK_MODES.includes(value) ? value : 'smart';
}
class NetworkPaths {
  constructor({ inspect = snapshot, resolve = resolveBound, now = Date.now, mode,
    readRoutes = inspect === snapshot && process.platform === 'win32' ? readTunnelRoutes : null } = {}) {
    // smart=物理网卡优先，失败再试代理/虚拟网卡/系统；physical=仅物理网卡直连，
    // 不可用时明确失败、绝不切回 TUN；system=跟随系统路由。
    this.mode = networkMode(mode || process.env.TVBOX_NETWORK_MODE);
    this.inspect = inspect;
    this.readRoutes = readRoutes;
    this.tunnels = new Set();
    this.resolve = resolve;
    this.now = now;
    this.preferred = new Map();
    this.answers = new Map();
    this.interrupted = new Map();
    this.routes = [system];
    this.nextCheck = 0;
    this.nextProxyCheck = 0;
  }
  refresh() {
    const now = this.now();
    if (now < this.nextCheck) return;
    this.nextCheck = now + 3000;
    let state;
    try { state = this.inspect(); } catch { return; }
    const signature = JSON.stringify(state);
    if (signature !== this.signature) {
      this.signature = signature;
      this.tunnels.clear();
      this.nextRoutes = 0;
    }
    const direct = state.interfaces.filter(nic=>tunnelDns(nic,state.servers));
    if (!direct.length && this.readRoutes && now >= this.nextRoutes && !this.pendingRoutes) {
      this.nextRoutes = now + 60000;
      this.pendingRoutes = this.readRoutes().then(addresses=>{
        if (this.signature !== signature) return;
        this.tunnels = addresses;
        this.nextCheck = 0;
      }).catch(()=>{}).finally(()=>{ this.pendingRoutes = null; });
    }
    const tunnels = state.interfaces.filter(nic=>direct.includes(nic) || this.tunnels.has(nic.address));
    const proxies = configuredProxies(this.manual);
    const key = JSON.stringify([state,proxies,tunnels]);
    if (key === this.fingerprint) return;
    this.fingerprint = key;
    this.preferred.clear();
    this.answers.clear();
    this.interrupted.clear();
    this.tunnel = tunnels.length > 0;
    this.fake = this.tunnel || state.interfaces.some(nic=>nic.pointToPoint);
    const proxyRoutes = proxies.map(proxy =>
      this.routes.find(p=>p.id===proxy) ||
      { id:proxy, kind:'proxy', http:proxyAgent(proxy,false), https:proxyAgent(proxy,true) });
    // 物理网卡用自己的地址发 DNS 请求，不能把隧道内的 DNS 当作公网解析器。
    const servers = state.servers.filter(ip => !tunnels.some(nic => tunnelDns(nic,[ip])));
    const physical = [], virtual = [];
    for (const nic of state.interfaces) {
      if (physical.some(p=>p.id===nic.address) || virtual.some(p=>p.id===nic.address)) continue;
      if (tunnels.includes(nic) || benchmark(nic.address) || nic.pointToPoint)
        virtual.push({ ...nic, id:nic.address, kind:'virtual', servers: state.servers });
      else
        physical.push({ ...nic, id:nic.address, kind:'interface', servers });
    }
    // 1.9.23 网络模式：默认物理网卡优先（对应 DNS 直连），物理均连不上
    // 才尝试代理、虚拟网卡与系统网络；仅物理模式不回退，跟随系统只用系统路由。
    this.routes = this.mode === 'physical' ? physical
      : this.mode === 'system' ? [system, ...proxyRoutes]
      : [...physical, ...proxyRoutes, ...virtual, system];
  }
  checkProxy() {
    if (this.checking) return this.checking;
    if (this.now() < this.nextProxyCheck || process.platform !== 'win32' ||
        /^(off|none|0)$/i.test(process.env.TVBOX_OUTBOUND_PROXY || '')) return;
    this.nextProxyCheck = this.now() + 30000;
    this.checking = readSystemProxy().then(value => {
      if (this.manual !== value) { this.manual = value; this.nextCheck = 0; }
    }).finally(() => { this.checking = null; });
    return this.checking;
  }
  preferredId(key) {
    const hit = this.preferred.get(key);
    return hit && hit.until > this.now() ? hit.id : null;
  }
  plan(host, group) {
    if (!external(host)) return [system]; // 本地/内网地址不参与选路
    this.refresh();
    const family = net.isIP(host.replace(/^\[|\]$/g,''));
    const skipProxy = (process.env.NO_PROXY || '').toLowerCase().split(',').some(item=>{
      const suffix = item.trim().replace(/^\*?\./,'');
      return item.trim()==='*' || (suffix && (host===suffix || host.endsWith('.'+suffix)));
    });
    // 隧道已由 system 覆盖。其他网卡仅在实际尝试时才通过 resolveBound 重新解析。
    const routes = this.routes.filter(p => !(p.kind==='proxy' && skipProxy) &&
      (!family || !p.family || family===p.family));
    const first = this.preferredId(host) || (group && this.preferredId(group));
    const index = routes.findIndex(p=>p.id===first);
    if (index>0) routes.unshift(routes.splice(index,1)[0]);
    // 已经交付部分正文时不能拼入其他来源，下一次 Range/分片重读优先试剩余路径。
    const broken = this.interrupted.get(host);
    if (broken && broken.until > this.now()) {
      const bad = routes.findIndex(p=>p.id===broken.id);
      if (bad>=0) routes.push(routes.splice(bad,1)[0]);
    }
    return routes;
  }
  accept(host, path, group) {
    if (!external(host) || !this.routes.includes(path)) return;
    this.interrupted.delete(host);
    const value = { id:path.id, until:this.now() + 5 * 60000 };
    remember(this.preferred,host,value);
    if (group && !this.preferredId(group)) remember(this.preferred,group,value);
  }
  reject(host,path,group,interrupted=false) {
    if (interrupted) remember(this.interrupted,host,{id:path.id,until:this.now()+30000});
    for (const key of [host,group]) {
      if (key && this.preferredId(key) === path.id) this.preferred.delete(key);
    }
    if (path.address) this.answers.delete(path.id+'|'+host);
  }
  options(route, secure) {
    if (route.kind==='system') return { [managed]:true };
    if (route.kind==='proxy') return { [managed]:true, agent:secure ? route.https : route.http };
    return { [managed]:true, localAddress:route.address, family:route.family, autoSelectFamily:false,
      lookup:(host,opts,cb) => {
        if (route.kind === 'virtual') {
          // 虚拟网卡走隧道 DNS，fake-ip(198.18) 答案也要接受，不能按公网过滤。
          dns.promises.lookup(host,{family:route.family,all:true}).then(ips=>{
            if (!ips.length) return cb(Object.assign(Error('DNS lookup failed'),{code:'ENOTFOUND'}));
            if (opts.all) cb(null,ips); else cb(null,ips[0].address,route.family);
          },cb);
          return;
        }
        const key = route.id+'|'+host;
        let hit = this.answers.get(key);
        if (!hit || hit.until <= this.now()) {
          hit = { until:this.now()+4000, promise:this.resolve(host,route) };
          remember(this.answers,key,hit);
        }
        hit.promise.then(ips=>{
          const ip = ips[0];
          if (!ip) return cb(Object.assign(Error('DNS lookup failed'), {code:'ENOTFOUND'}));
          if (!hit.ready) {
            hit.until = this.now()+Math.min(60000,(ip.ttl ?? 30)*1000);
            hit.ready = true;
          }
          if (opts.all) cb(null,ips.map(a=>({address:a.address,family:route.family})));
          else cb(null,ip.address,route.family);
        },err=>{ if (this.answers.get(key)===hit) this.answers.delete(key); cb(err); });
      } };
  }
}
const network = new NetworkPaths();
const retryStatus = code => [403,408,421].includes(code) || (code>=500 && code<=599);
module.exports = { NetworkPaths, network, external, managed, retryStatus, resolveBound, tunnelAddresses, readTunnelRoutes, networkMode, NETWORK_MODES };
