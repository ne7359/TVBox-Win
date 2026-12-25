'use strict';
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
    return url.protocol==='https:' ? url.href : null;
  } catch { return null; }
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
  const url=site._python;
  const {status,bytes}=await download({url},rec.controller.signal);
  if (status!==200) throw Error('下载 Python 规则失败 HTTP '+status);
  if (bytes.length>1024*1024) throw Error('Python 规则超过 1 MiB');
  const code=bytes.toString('utf8').replace(/^\uFEFF/,'');
  if(!/^\s*class\s+Spider\b/m.test(code)) throw Error('Python 规则未定义 Spider 类');
  rec.controller.signal.throwIfAborted();
  const {createRuntime}=require('../python/runtime.cjs');
  rec.runtime=createRuntime(url,site.ext || '',code);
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
      return normalize(result,action,site._python);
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

module.exports={pythonSpec,pythonEngineCall,closePython,methodArgs,normalize};
