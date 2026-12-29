'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {download, publicUrl, requestHeaders} = require('../python/http.cjs');
const {posterFields, posterUrl} = require('./poster');

// Keep a Spider instance across detail/play: some subscriptions build an episode
// map in detailContent. Serialize calls to each instance and bound live renderers.
const sessions = new Map();
const MAX_GUESTS = 3;
const MAX_QUEUE = 8;
const IDLE_MS = 5 * 60000;

function pythonSpec(api, base) {
  if (typeof api !== 'string' || !/\.py(?:[?#]|$)/i.test(api)) return null;
  try {
    const url=publicUrl(new URL(api,base));
    return (url.protocol==='https:' || url.protocol==='http:') ? url.href : null;
  } catch { return null; }
}

// 本地 py 文件夹支持（1.9.17）：只允许用户导入配置所在目录下的相对 .py。
// api 必须是相对路径（./py/xxx.py），绝对路径、盘符、UNC、协议地址一律拒绝；
// 解析后必须仍在配置目录内，../ 逃出目录拒绝。文件名含中文/emoji/空格/@ 原样保留。
function localPythonSpec(api, localDir) {
  if (typeof api !== 'string' || typeof localDir !== 'string' || !path.isAbsolute(localDir)) return null;
  let rel = api.trim().split(/[?#]/)[0];
  if (!/\.py$/i.test(rel) || /\0/.test(rel)) return null;
  try { rel = decodeURIComponent(rel); } catch { return null; }
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel) || rel.startsWith('//') || rel.startsWith('\\\\') ||
      path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null;
  const root = path.resolve(localDir);
  const file = path.resolve(root, ...rel.replace(/\\/g, '/').split('/'));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  if (!/\.py$/i.test(file)) return null;
  return { kind: 'local', file, root };
}

// 读取本地脚本：realpath 后再验一次目录边界，符号链接指向目录外同样拒绝。
async function readLocalPython(spec) {
  const [root, file] = await Promise.all([fs.realpath(spec.root), fs.realpath(spec.file)]);
  if (!file.startsWith(root + path.sep) || !/\.py$/i.test(file)) throw Error('本地 Python 规则不在配置目录内');
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw Error('本地 Python 规则不是文件');
  if (stat.size > 1024 * 1024) throw Error('Python 规则超过 1 MiB');
  return fs.readFile(file);
}

function release(site) {
  const rec=sessions.get(site);
  if (!rec) return;
  sessions.delete(site);
  clearTimeout(rec.timer);
  rec.controller.abort();
  rec.runtime?.close();
}
function closePython(state) {
  for (const site of sessions.keys()) if (!state || state.sites.includes(site)) release(site);
}
function acquire(site) {
  const existing=sessions.get(site);
  if(existing) {
    if(existing.count>=MAX_QUEUE) throw Error('该 Python 站点正在处理其他请求');
    clearTimeout(existing.timer);
    return existing;
  }
  if(sessions.size>=MAX_GUESTS) {
    const idle=[...sessions].filter(([,r])=>!r.count).sort((a,b)=>a[1].lastUsed-b[1].lastUsed);
    if (!idle.length) throw Error('Python 站点繁忙，请稍后重试');
    release(idle[0][0]);
  }
  const rec={count:0,tail:Promise.resolve(),controller:new AbortController()};
  sessions.set(site,rec);
  return rec;
}

async function initialize(site,rec) {
  const spec=site._python;
  const local=spec && typeof spec==='object' && spec.kind==='local';
  let bytes;
  if (local) {
    try { bytes=await readLocalPython(spec); }
    catch (e) { throw Error('读取本地 Python 规则失败：'+e.message+'（确认 py 文件夹与配置 JSON 在同一目录）'); }
  } else {
    const {status,bytes:downloaded}=await download({url:spec},rec.controller.signal);
    if (status!==200) throw Error('下载 Python 规则失败 HTTP '+status);
    bytes=downloaded;
  }
  if (bytes.length>1024*1024) throw Error('Python 规则超过 1 MiB');
  const code=bytes.toString('utf8').replace(/^\uFEFF/,'');
  if(!/^\s*class\s+Spider\b/m.test(code)) throw Error('Python 规则未定义 Spider 类');
  rec.controller.signal.throwIfAborted();
  const {createRuntime}=require('../python/runtime.cjs');
  rec.runtime=createRuntime(local?'local://python-rule.py':spec,site.ext || '',code);
  const result=await rec.runtime.initialize();
  if (result.error) throw Error(result.error);
}

function methodArgs(action,p) {
  switch(action) {
    case 'home':return ['homeContent',[true]];
    case 'category':return ['categoryContent',[String(p.tid??''),String(p.pg||1),true,p.extend||{}]];
    case 'detail':return ['detailContent',[[String(p.id??'')]]];
    case 'search':return ['searchContent',[String(p.wd||''),false,String(p.pg||1)]];
    case 'play':return ['playerContent',[String(p.flag||''),String(p.id||''),[]]];
    default:throw Error('不支持的 Python 动作');
  }
}

function normalize(result,action,base) {
  if (result.error) return {error:String(result.error).slice(0,120)};
  if (action==='play') {
    if (!result.url) return {error:'Python 规则未返回播放地址'};
    const url=publicUrl(result.url);
    return {url:url.href,parse:result.parse,format:result.format,header:requestHeaders(result.header||result.headers)};
  }
  if(Array.isArray(result.list)) {
    for (const item of result.list) {
      // 各种别名都要经 Python 规则原有的公网地址校验，不能让前端回退到未校验的字段。
      if (!item || typeof item !== 'object') continue;
      for (const field of posterFields) {
        if (typeof item[field] !== 'string') continue;
        const pic = posterUrl({ vod_pic: item[field] }, base);
        try { item[field] = publicUrl(pic).href; } catch { item[field] = ''; }
      }
      const pic = posterUrl(item);
      if (pic) item.vod_pic = pic;
    }
  }
  return result;
}

async function pythonEngineCall(site,action,payload,abortToken) {
  if (!process.versions.electron || process.type!=='browser') throw Error('Python 规则需要 TVBox 桌面运行环境');
  if (abortToken?.stopped) throw Error('客户端已取消');
  const rec=acquire(site);
  rec.count++;
  const run=async()=>{
    if (rec.controller.signal.aborted) throw Error('Python 站点已重置，请重试');
    if (abortToken?.stopped) throw Error('客户端已取消');
    let timer;
    const task=async()=>{
      if(!rec.runtime) await initialize(site,rec);
      if(action==='init') return {ok:true};
      const result=await rec.runtime.call(...methodArgs(action,payload));
      return normalize(result,action,typeof site._python==='string'?site._python:'');
    };
    try {
      return await Promise.race([task(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Python 规则运行超时')),action==='search'?12000:30000);
      })]);
    } catch (err) {
      if(sessions.get(site)===rec) release(site);
      throw err;
    } finally { clearTimeout(timer); }
  };
  const job=rec.tail.then(run);
  rec.tail=job.catch(()=>{});
  try {return await job;}
  finally {
    rec.count--;
    if(!rec.count && sessions.get(site)===rec){
      rec.lastUsed=Date.now();
      rec.timer=setTimeout(()=>release(site),IDLE_MS);
      rec.timer.unref();
    }
  }
}

module.exports={pythonSpec,localPythonSpec,readLocalPython,pythonEngineCall,closePython,methodArgs,normalize};
