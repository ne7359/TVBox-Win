'use strict';
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const {external, network} = require('../network-paths');
const {decodeBody} = require('../response-body');
const MAX_BODY = 4*1024*1024;
const SAFE_HEADERS = new Set(['user-agent','accept','content-type','accept-language','referer','origin','range','x-requested-with']);

function publicUrl(raw) {
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port ||
      !external(u.hostname) || /(?:\.invalid|\.localhost|\.local|\.internal)\.?$/i.test(u.hostname)) {
    throw Error('Python 规则只能访问公网 HTTP(S) 地址');
  }
  return u;
}
function requestHeaders(source) {
  const headers = {};
  for (const [key,value] of Object.entries(source || {})) {
    if (!SAFE_HEADERS.has(key.toLowerCase()) || typeof value!=='string' || /[\r\n\0]/.test(value)) continue;
    headers[key.toLowerCase()] = value;
  }
  return headers;
}

// Filter the actual DNS result used by the socket, not a separate preflight lookup.
function lookup(host, options, cb) {
  dns.lookup(host,{all:true,family:options.family || 0},(err,rows)=>{
    if (err) return cb(err);
    network.refresh();
    const valid=rows.filter(({address})=>external(address) || (network.fake && /^198\.(18|19)\./.test(address)));
    if (!valid.length) return cb(Error('不支持本地地址'));
    if (options.all) cb(null,valid);
    else cb(null,valid[0].address,valid[0].family);
  });
}

async function download(input, signal, origins, hops=0) {
  const url=publicUrl(input.url);
  if (origins && !origins.has(url.origin)) throw Error('规则未声明此站点');
  const method=input.method || 'GET';
  if (!['GET','POST'].includes(method)) throw Error('不支持的请求方式');
  const body=typeof input.body==='string' && method==='POST' ? input.body : '';
  if (Buffer.byteLength(body)>256*1024) throw Error('请求过大');
  const headers=requestHeaders(input.headers);
  headers['accept-encoding']='gzip, deflate, br';
  const limit=Math.min(15000,Math.max(1000,Number(input.timeout)*1000||10000));
  const client=url.protocol==='https:'?https:http;
  const response=await new Promise((resolve,reject)=>{
    const req=client.request(url,{method,headers,lookup,agent:false,
      signal:AbortSignal.any([signal,AbortSignal.timeout(limit)])},resolve);
    req.on('error',reject);
    req.end(body||undefined);
  });
  const status=response.statusCode;
  if ([301,302,303,307,308].includes(status) && response.headers.location) {
    response.destroy();
    const next=publicUrl(new URL(response.headers.location,url));
    if (hops>=3 || next.origin!==url.origin) throw Error('不支持跨站重定向');
    return download({...input,url:next.href,method:[307,308].includes(status)?method:'GET'},signal,origins,hops+1);
  }
  const parts=[];
  let size=0;
  for await(const chunk of response) {
    if ((size+=chunk.length)>MAX_BODY) throw Error('响应过大');
    parts.push(chunk);
  }
  const bytes=await decodeBody(Buffer.concat(parts),response.headers['content-encoding'],MAX_BODY);
  return {status,url:url.href,headers:{'Content-Type':response.headers['content-type'] || ''},bytes};
}

function allowedOrigins(code, source, extend) {
  const origins=new Set();
  try { origins.add(publicUrl(source).origin); } catch {} // 本地脚本无公网来源，只认代码/ext 声明的域名
  const literals=code.match(/https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?/gi)||[];
  for (const value of [...literals,typeof extend==='string'?extend:extend?.url]) {
    try { origins.add(publicUrl(value).origin); } catch {}
    if (origins.size>=32) break;
  }
  return origins;
}
module.exports={publicUrl,download,requestHeaders,allowedOrigins};
