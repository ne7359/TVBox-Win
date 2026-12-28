'use strict';
// 第三方引擎升级后手工重放。每个补丁都检查唯一锚点，防止误改其他站点。
const fs = require('node:fs');
const path = require('node:path');
const entry = path.resolve(__dirname, '../backend/index.js');
const launch = 's.dailyTransfer.prepare(),';
const marker = '/* TVBox Win: daily transfer disabled */';
const anchor = 's.get("/health",';

function patchLaunch(source) {
  const original = launch + anchor;
  const patched = marker + anchor;
  const count = token => source.split(token).length - 1;
  if (count(patched) === 1 && !source.includes('.dailyTransfer.prepare(')) return source;
  if (count(original) !== 1 || count('.dailyTransfer.prepare(') !== 1 || source.includes(marker)) {
    throw Error('引擎启动逻辑已变化，请核对每日任务入口并更新补丁和回归测试');
  }
  return source.replace(original, patched);
}

// 蜗牛详情页会正常返回影片资料，只有网盘区域标出登录限制。
// 只在没有可解析的分享链接时保留这个信号，不传出页面、链接或登录凭据。
const emptyDetail = 'm=OFt(c,n);if(!m.length)return d;';
const loginDetail = 'm=OFt(c,n);if(!m.length)return require("./site-access.cjs").woniuDetail(d,c,!!e.cookie);';
function patchBase(source) {
  const result = patchLaunch(source);
  const count = token => result.split(token).length - 1;
  if (count(emptyDetail) + count(loginDetail) !== 1) {
    throw Error('蜗牛详情解析已变化，请核对登录限制判断和回归测试');
  }
  return result.replace(emptyDetail, loginDetail);
}

// 阿里云盘复用引擎的网盘注册表、选集编码、播放及设置路由。
// 分享页只能试看时单独命名，不生成误导用户的原画/极速线路。
const aliPatches = [
  ['Be0={quark:', 'Be0={ali:require("./alipan.cjs").sharePattern,quark:'],
  ['["thunder","\\u8FC5\\u96F7"],["direct","Direct"]]', '["thunder","\\u8FC5\\u96F7"],["ali","阿里云盘"],["direct","Direct"]]'],
  ['function NCt(e,t,n){return e==="quark"', 'function NCt(e,t,n){return e==="ali"?new(require("./alipan.cjs").AliPan)(n):e==="quark"'],
  ['function s_t(e){return["quark"', 'function s_t(e){return["ali","quark"'],
  ['function f1(e){return{quark:', 'function f1(e){return{ali:"阿里云盘",quark:'],
  ['function n_t(e,t,n,s,c,l){if(e.id==="baidu")',
    'function n_t(e,t,n,s,c,l){if(e.id==="ali"&&t.preview)return[zn(d1(e.name,"试看",n,s),t.files.map(v=>Nm(e,t,v,"preview")))];if(e.id==="baidu")'],
  ['priority:"quark,uc,baidu,pan115', 'priority:"quark,uc,baidu,ali,pan115'],
  ['function PCe(e){let t=["quark","uc","baidu","pan115"', 'function PCe(e){let t=["quark","uc","baidu","ali","pan115"'],
  ['Wvt={quark:', 'Wvt={ali:{refreshtoken:"/pan/ali/refreshToken"},quark:'],
  ['SCe={quark:', 'SCe={ali:["refreshtoken"],quark:'],
  ['providers:{quark:g.quark', 'providers:{ali:await e.panService.registry.get("ali").status(),quark:g.quark'],
  // 复用 Wee 的二维码生成、任务表、过期清理和取消接口。
  ['async createTask(t){if(t==="quark")', 'async createTask(t){if(t==="ali")return this.server.panService.registry.get("ali").startQr();if(t==="quark")'],
  ['async poll(t,n){this.cleanup();let s=Of.get(n);', 'async poll(t,n){this.cleanup();if(t==="ali")return this.server.panService.registry.get("ali").pollQr(n,Of);let s=Of.get(n);'],
  ['return await e.credentials.setCredential(l,d,String(c.body?.value||"")),yn(',
    'return l==="ali"?await e.panService.registry.get("ali").setCredential(String(c.body?.value||"")):await e.credentials.setCredential(l,d,String(c.body?.value||"")),yn('],
  ['return await e.credentials.setCredential(l,d,""),yn(',
    'return l==="ali"?await e.panService.registry.get("ali").setCredential(""):await e.credentials.setCredential(l,d,""),yn('],
  // 盘搜、珈珈、九七及站点自己的网盘白名单。
  ['!t||t.includes("alipan")||t.includes("aliyundrive")||t.includes("magnet:?xt")', '!t||t.includes("magnet:?xt")'],
  ['function Jpe(e){let t=', 'function Jpe(e){if(Be0.ali.test(e)||/^(ali|aliyun|alipan|aliyundrive)$/i.test(e))return"阿里云盘";let t='],
  ['function q0r(e){let t=', 'function q0r(e){if(Be0.ali.test(e))return true;let t='],
  ['function QUt(e){let t=', 'function QUt(e){if(Be0.ali.test(e))return true;let t='],
  ['let l=String(c?.url||"").trim();sO(l)', 'let l=require("./alipan.cjs").withPassword(String(c?.url||"").trim(),c?.password||c?.pwd);sO(l)'],
  ['String(l?.share_url||"")}async function Mm0', 'require("./alipan.cjs").withPassword(String(l?.share_url||""),l?.share_pwd||l?.password)}async function Mm0'],
  ['(?:quark\\.cn|uc\\.cn|baidu\\.com|123pan', '(?:quark\\.cn|uc\\.cn|baidu\\.com|alipan\\.com|aliyundrive\\.com|123pan'],
  ['(?:quark|uc|baidu|123|guangya|xunlei|115)', '(?:quark|uc|baidu|alipan|aliyundrive|123|guangya|xunlei|115)'],
  ['c==="pan115"&&n.add("115")', 'c==="pan115"?n.add("115"):c==="ali"&&n.add("阿里云盘")'],
  ['if(U0r(g))continue;let y=Pm0', 'if(!$0r(g))continue;let y=Pm0'],
  ['function U0r(e){return e===3}function $0r(e){return{1:"baidu",2:"quark",4:', 'function $0r(e){return{1:"baidu",2:"quark",3:"aliyun",4:'],
  ['function F0r(e){return{1:"Baidu",2:"Quark",4:', 'function F0r(e){return{1:"Baidu",2:"Quark",3:"阿里云盘",4:'],
  ['PMt=["quark","uc","baidu","pan115"', 'PMt=["quark","uc","baidu","ali","pan115"'],
  ['uUt=["quark","uc","baidu","pan115"', 'uUt=["quark","uc","baidu","ali","pan115"'],
  ['function nu0(e,t=[],n=-1){let s=', 'function nu0(e,t=[],n=-1){if(e==="ali")return"阿里云盘";let s='],
  ['function vu0(e){return{quark:', 'function vu0(e){return{ali:"阿里云盘",quark:'],
  [String.raw`&&(/pan\.quark\.cn\/s\//i.test(t)||/drive\.uc`, String.raw`&&(Be0.ali.test(t)||/pan\.quark\.cn\/s\//i.test(t)||/drive\.uc`]
];

// 木偶/玩偶详情：分享链接提取补新模板（.module-row-title），解析失败带回
// 真实原因与分享链接；片库详情资源接口已启用人机验证时明确报错，
// 不再返回空列表让播放器只显示「未获取到影片详情」。
const detailPatches = [
  ['d=c(".module-row-text").map((v,w)=>c(w).attr("data-clipboard-text")).get();d.length||(d=c(".module-row-info p").map((v,w)=>ds(c(w))).get()),d=d.map(v=>String(v||"").trim()).filter(Boolean),s&&d.reverse();',
   'd=require("./site-access.cjs").shareLinks(c);s&&d.reverse();'],
  ['if(!d.length)return m;let y=(await n.detail(l||t,d))?.list?.[0]||{};return{...y,...m,vod_play_from:y.vod_play_from,vod_play_url:y.vod_play_url,vod_content:m.vod_content||y.vod_content}',
   'let y=d.length?(await n.detail(l||t,d))?.list?.[0]||{}:{};return require("./site-access.cjs").panDetailResult(m,d,y)'],
  ['function vLt(e){let t=new Set;return e(".module-row-text").each((n,s)=>p2e(t,e(s).attr("data-clipboard-text"))),e(".module-row-info p").each((n,s)=>p2e(t,Bs(e(s)))),e("[data-clipboard-text]").each((n,s)=>p2e(t,e(s).attr("data-clipboard-text"))),[...t].filter(Boolean)}',
   'function vLt(e){return require("./site-access.cjs").shareLinks(e)}'],
  ['if(!d.length)return m;let y=(await n.detail(c||t,d))?.list?.[0]||{};return{...y,...m,vod_play_from:y.vod_play_from,vod_play_url:y.vod_play_url,vod_content:m.vod_content||y.vod_content}',
   'let y=d.length?(await n.detail(c||t,d))?.list?.[0]||{}:{};return require("./site-access.cjs").panDetailResult(m,d,y)'],
  ['return Pl0({...s,name:l||s.name,pic:d||s.pic},m)}',
   'let r=Pl0({...s,name:l||s.name,pic:d||s.pic},m);return r.length?r:[{...g0({id:s.detailUrl||t,name:l||s.name,pic:d||s.pic}),error:"片库资源接口已启用人机验证，桌面端暂时无法获取网盘选集，请更换站点或稍后重试"}]}'],
  ['return d.length?l0(Pl0(m,d)):g0(m)}',
   'return d.length?l0(Pl0(m,d)):{...g0(m),error:"片库资源接口已启用人机验证，桌面端暂时无法获取网盘选集，请更换站点或稍后重试"}}']
];

// 悦悦的验证信号可能出现在取链结果或实际清单。两处都在引擎内识别，
// 避免把验证页面地址写入日志，或将占位片段继续交给播放器。
const yueyuePatches = [
  ['if(rGt(l)){let T=String(l.check_page_url||"").trim();throw console.warn(`[WexAiYueYue] play verify required, vodId=${s[3]}, collectionId=${s[0]}, checkUrl=${T}`),new Error("' +
    String.raw`\u60A6\u60A6\u89E6\u53D1\u6ED1\u5757\u6821\u9A8C\uFF0C\u5F53\u524D\u8BBE\u5907ID\u9700\u8981\u9A8C\u8BC1")}`,
    'if(rGt(l))return require("./site-access.cjs").yueyueVerification();'],
  [String.raw`I=zjt(t),N=String(v.data||"").split(/\r?\n/).map(C=>`,
    String.raw`I=zjt(t),lines=String(v.data||"").split(/\r?\n/),access=require("./site-access.cjs");if(access.isYueYueVerificationPlaylist(lines,y))return access.yueyueVerification(n);let N=lines.map(C=>`]
];

// 夸克分享的总数位于 metadata._total，旧 collectFiles 只取 data 且在第三层截断。
// 继续使用提供方的登录、字段转换、文件筛选和播放接口。
const quarkPatches = [
  ['let s=[];return await this.collectFiles({shareId:t,stoken:n,folderId:"0",path:"",depth:0,files:s,visited:new Set}),lr("share.list.ok",',
    'let s=await require("./quark-share.cjs").collectMediaFiles(this,t,n,{url:gr.shareDetailUrl,normalize:Da0,isMedia:LRt,join:URt,log:lr});return lr("share.list.ok",'],
  ['if(lr("save.task.poll.ok",', 'if(require("./quark-save.cjs").checkTask(s),lr("save.task.poll.ok",'],
  ['shareId:c[n(499,"suPw")],stoken:l,fileName:m[n(668,"7Fnd")]',
    'shareId:c[n(499,"suPw")],stoken:l,parentId:m.parentId,fileName:m[n(668,"7Fnd")]'],
  ['this.post(gr.saveFileUrl,{fid_list:[t.fid],fid_token_list:[t.shareFidToken],pdir_fid:"0",',
    'this.post(gr.saveFileUrl,{fid_list:[t.fid],fid_token_list:[t.shareFidToken],pdir_fid:t.parentId||"0",']
];

// 夸克和 UC 有多个同名方法。只替换带夸克日志标识的区间。
function patchQuarkSave(source) {
  const sections = [
    ['async createPlayLinks(t,n,s){', '}async collectFiles({shareId:t,stoken:n,folderId:s,path:c,depth:l,files:d,visited:m}){if(!(l>gr.maxDepth',
      'let c="";try{lr("play.create.start",', 'return require("./quark-save.cjs").createPlayLinks(this,t,n,s,lr)'],
    ['async ensureSaveDir(){', '}async saveFile(t,n){return lr("save.file.start",',
      'if(this.saveDirId)return lr("save.dir.cache.hit",', 'return require("./quark-save.cjs").ensureDirectory(this,gr,lr)']
  ];
  for (const [begin, end, original, replacement] of sections) {
    const anchor = begin + replacement + end;
    if (source.includes(anchor) && source.split(anchor).length === 2 && !source.includes(begin + original)) continue;
    const start = source.indexOf(begin + original);
    const stop = source.indexOf(end);
    if (start < 0 || stop <= start || source.lastIndexOf(begin + original) !== start ||
        source.lastIndexOf(end) !== stop || source.includes(anchor)) throw Error('夸克转存引擎锚点已变化，请核对 ' + begin);
    source = source.slice(0, start) + begin + replacement + source.slice(stop);
  }
  return source;
}

function applyPatches(result, patches, name) {
  for (const [before, after] of patches) {
    const oldCount = result.split(before).length - 1;
    const newCount = result.split(after).length - 1;
    if (oldCount + newCount !== 1) throw Error(name + '引擎锚点已变化，请核对 ' + before);
    if (oldCount) result = result.replace(before, () => after);
  }
  return result;
}

function patchEngine(source) {
  const result = applyPatches(patchBase(source), aliPatches, '阿里云盘');
  const withDetail = applyPatches(result, detailPatches, '木偶/玩偶详情');
  const withVerification = applyPatches(withDetail, yueyuePatches, '悦悦验证');
  return patchQuarkSave(applyPatches(withVerification, quarkPatches, '夸克分享'));
}

if (require.main === module) {
  const source = fs.readFileSync(entry, 'utf8');
  const result = patchEngine(source);
  if (result !== source) {
    if (process.argv.includes('--check')) throw Error('引擎补丁不完整，请执行 npm run patch:engine 后复测');
    fs.writeFileSync(entry, result);
  }
  console.log('引擎检查通过，已禁用每日转存，并检查站点验证、阿里云盘及夸克分享补丁');
}
module.exports = { patchEngine, patchBase };
