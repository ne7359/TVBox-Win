'use strict';
/**
 * External TVBox source engine.
 *
 * Turns arbitrary TVBox config URLs (饭太硬-style "JPEG + base64" payloads, commented
 * JSON, plain JSON) into annotated configs, and executes their sites on Node without
 * the Android Dex runtime:
 *   - type 0/1  CMS (苹果CMS provide/vod, JSON & XML)        -> cmsEngine
 *   - csp_AppYsV2 / csp_AppYsV3 generic app APIs             -> appysEngine
 *   - js: inline / *.js drpy-style spiders                   -> drpyEngine (worker sandbox)
 *   - type 3 HTTP(S) *.py Spider rules                         -> isolated Pyodide worker
 *   - csp_* classes with a native built-in equivalent        -> backend alias proxy
 *   - type 4 sites + config.lives (m3u/txt/json)             -> livesEngine (incl. a
 *     virtual "📺 直播" site rendered through the normal video grid)
 *   - everything else (dex jar spiders)                      -> honest per-site error
 *
 * Source configuration, cache and dispatch live here. Protocol adapters are in ./sources/.
 */
const { httpRequest, endpoints, setEndpoints, headerRulesFromConfig } = require('./sources/http');
const { cleanJsonText, tryJsonParse, parseConfigBuffer, fetchTVBoxConfig, fetchWarehouseList } = require('./sources/config');
const { CORPUS_URL, setCorpusDir, normalizeName, matchCorpusSite, getCorpusRegistry, buildCorpusSourceState } = require('./sources/corpus');
const { cmsEngineCall, appysEngineCall, appgetEngineCall, appgetExtUrl, didaEngineCall, didaBase, PornZooVideosEngineCall, pornhubEngineCall, porntrexEngineCall, xvideosEngineCall,
  youjizzEngineCall, spankbangEngineCall, redtubeEngineCall, xhamsterEngineCall,
  appdramaEngineCall, appqiEngineCall, bridgeEngineCall,
  isAppDramaExt, appqiExtInfo, bridgeSiteInfo, isEncryptedAppGetExt } = require('./sources/adapters');
const { preparedDetail } = require('./sources/cms-details');
const { getLives, collectLiveGroups, livesEngineCall, parseM3UChannels, parseTxtChannels, channelLines } = require('./sources/lives');
const liveHealth = require('./sources/live-health');
const parseService = require('./sources/parse');
const { pansooEngineCall } = require('./sources/pansoo');
const {
  PANSEARCH_API,
  normalizePanSearchConfig,
  pansearchEngineCall
} = require('./sources/pansearch');
const { sharePattern } = require('../backend/alipan.cjs');
const { xbpqEngineCall, isXbpqConfig } = require('./sources/xbpq');
const { killStateWorkers, drpyEngineCall } = require('./sources/drpy');
const { pythonSpec, localPythonSpec, pythonEngineCall, closePython } = require('./sources/python');

const CONFIG_CACHE_MS = 10 * 60 * 1000;
let backendOkCache = { at: 0, ok: false };
let readLocalConfig;
function init(opts = {}) {
  setEndpoints(opts);
  readLocalConfig = opts.readLocalConfig;
  backendOkCache = { at: 0, ok: false };
  liveHealth.configure(opts);
  parseService.configure(opts);
  if (opts.corpusDir) setCorpusDir(opts.corpusDir);
}

/* ================================================================
 * Engine resolution & annotation
 * ================================================================ */
// jar classes served by the native PanSoo (九七盘搜) adapter — rich netdisk data
const CSP_PANSOO = new Set(['S_zps', 'MiSou', 'PanSearch', 'YpanSo', 'Qupans', 'YunPanBa', 'QiLeSo', 'TianYiSo']); // 云盘吧/奇乐搜/天翼搜索：盘搜类，走真 PanSoo 适配

const CSP_ALIAS = {
  douban: 'douban', DOUBAN: 'douban', Douban: 'douban',
  wogg: 'muou', WoGG: 'muou', WOGG: 'muou', Wogg: 'muou',
  AiNewWogg: 'wogg', NewWogg: 'wogg',   // 玩偶|4K（王二小等 Guard 包）→ 内置玩偶站
  huya: 'huya', Huya: 'huya',
  // 盘搜/网盘聚合类 jar（饭太硬 私有四盘、肥猫 本地代理盘搜）→ 内置网盘聚合搜索
  BpanSo: 'jutou',
  XiPan: 'jutou',
  BiXin: 'jutou',   // 彼心|139Pan 盘搜类 → 内置网盘聚合搜索（类别等价）
  // 饭太硬 28 锁定站的内容等价映射（同名优先：文采/热播/易听；类别对齐：秒播/多线/动漫/听书/体育）
  DouDou: 'douban', YGP: 'douban', Music: 'musicaikg', Seedhub: 'huajuan',
  T4: 'pianku', NewCz: 'libvio', Hmys: 'hanxiaoquan', Bttwoo: 'bobo',
  Nmyswv: 'wexYueYue', AppTT: 'rebo', Fy: 'appv7dashixiong',
  App99: 'rebo', AppSx: 'wexYueYue', Auete: 'libvio', SixV: 'jutou',
  AiDj: 'duanjuxingya', Dm84: 'pianku', Kanqiu: 'huya', LiveGz: 'douyu',
  Alllive: 'douyu', Tingshu275: 'bookaishijie', KkSs: 'huajuan', UuSs: 'jutou',
  douyu: 'douyu', Douyu: 'douyu',
  bilibili: 'bilibili', Bilibili: 'bilibili', Bili: 'bilibili', bili: 'bilibili',
  duoduo: 'duoduo', DuoDuo: 'duoduo',
  huban: 'huban', Huban: 'huban',
  muou: 'muou', MuOu: 'muou',
  // 王二小 Guard 包（csp_*Guard）→ 内置同名站：类名核心与后端 key 对应
  PanConfig: 'baseset', MyPan: 'mypan', HuaJuan: 'huajuan', GuanYing: 'guanying',
  QwMkv: 'qwmkv', PianKu: 'pianku', JuTou: 'jutou', Libvio: 'libvio',
  ZhiNan4K: 'zhinan4k', WoNiu4K: 'woniu4k', Pan1Me: 'pan123ziyuan', YiDong4K: 'yidong4k',
  HanXiaoQuan: 'hanxiaoquan', GuaZi: 'guazi', DuBoKu: 'wexDuBoKu', YueYue: 'wexYueYue',
  WenCai: 'wencai', Jpys: 'wencai', Douban2: 'douban', FengYe4K: 'wexfengye4k', YiYs: 'yiyingshi', ReBo: 'rebo',
  BoBo: 'bobo', IkanBot: 'ikanbot', HuYa: 'huya', DouYu: 'douyu',
  ManJuAiHongGuo: 'manjuhongguo', ManJuAiHuoLong: 'manjuhuolong', ManJuAiQiMao: 'manjuqimao',
  ManJuAiXiFan: 'manjuxifan', ManJuAiHeMa: 'hema',
  DuanJuAiHaoKan: 'baiduduanju', DuanJuAiQiMiao: 'duanjuqimiao',
  DuanJuAiXingYa: 'duanjuxingya', DuanJuAiWeiGuan: 'duanjuweiguan',
  AnimeXiFan: 'animexifan', AnimeCiYuanCheng: 'animeciyuancheng', AnimeAiMoDu: 'animemodu',
  BookHongGuo: 'bookhongguo', BookHeMa: 'bookhema', BookAiYueTing: 'bookaiyueting',
  ChildrenAiBaoBao: 'childrenaibaobao', ChildrenAiBeiWa: 'childrenaibeiwa', ChildrenAiTuTu: 'childrenaitutu',
  MusicAiQingTing: 'musicaiqingting', MusicAiKuWoa: 'musicaikuwoa', MusicAi163: 'musicai163',
  MusicAiKuWo: 'musicaikuwo', MusicAiLunHui: 'musicailunhui',
  SportAiFeiQiu: 'sportaifeiqiu', SportAiGuaZi: 'sportaiguazi', SportAiKanQiuTong: 'sportaikanqiutong',
  SportAiKanqiu: 'sportaikanqiu', SportAiKaFei: 'sportaikafei', SportAiWwe: 'sportaiwwe',
  FakeAi115Share: 'fake115share', BiliYs: 'biliys',
  SoAiHaiYin: 'soaihaiyin', SoAiPanSoo: 'soaipansoo', SoKaKa: 'sokaka', Push: 'push',
  // 摸鱼儿 / 四次元等 Guard 包的同名内置站
  FishConfig: 'baseset', Config: 'baseset', ALLLive: 'livetovod',
  Yidong4K: 'yidong4k', WoNiu: 'woniu4k', Gying: 'guanying', FishCloud: 'huajuan',
  Duboku: 'wexDuBoKu', Ikanbot: 'ikanbot', BiliYS: 'biliys',
  AnimeXifan: 'animexifan', AnimeHuazi: 'animehuazi',
  ShortQimao: 'duanjuqimiao', ShortHema: 'hema', ShortWeiguan: 'duanjuweiguan',
  ShortHaokan: 'baiduduanju', ShortXingya: 'duanjuxingya',
  '4KZhinan': 'zhinan4k', PanWebShareHJ: 'huajuan',
  Hxq: 'hanxiaoquan', FishHxq: 'hanxiaoquan', AppRJ: 'rebo',
  QingtingFM: 'musicaiqingting', SportsFeiqiu: 'sportaifeiqiu',
  SportQiutong: 'sportaikanqiutong', QiutongTY: 'sportaikanqiutong',
  MyDrive: 'mypan',
  Kugou: 'musicaikg', SaoHuo: 'rebo', Czsapp: 'rebo', CZ: 'rebo',
  Kan360: 'guazi', SP360: 'guazi', KZN: 'zhinan4k', JSo: 'sokaka',
  TuXiaoBei: 'childrenaitutu', BeiLeHu: 'childrenaibeiwa',
  TingBookJinXia: 'bookaiyueting', TingJinxia: 'bookaiyueting',
  Sports88: 'sportaikanqiu', SportsKafei: 'sportaikafei', Sir88: 'sportaikanqiu',
  MeijuMi: 'pianku', // Xb6v 新版6v走语料同站（见 corpusByClass），不再接片库类别等价
  Hanquan: 'hanxiaoquan',
  BiliYS: 'bilibili',
  Ikanbot: 'ikanbot',
  Duboku: 'wexDuBoKu',
  Libvio: 'libvio',
  QingtingFM: 'musicaiqingting',
  AppLY: 'musicailiyuan',
  AppRJ: 'rebo',
  SportsGuazi: 'sportaiguazi',
  SportsFeiqiu: 'sportaifeiqiu',
  SportsKafei: 'sportaikafei',
  SportQiutong: 'sportaikanqiutong',
  Sports88: 'sportaikanqiu',
  AnimeModu: 'animemodu',
  ShortXingya: 'duanjuxingya',
  ShortHaokan: 'baiduduanju',
  ShortQimao: 'duanjuqimiao',
  ShortHema: 'hema',
  Yidong4K: 'yidong4k',
  '4KZhinan': 'zhinan4k',
  Zhinan4K: 'zhinan4k',
  PanWebShareHJ: 'huajuan',
  duoduo: 'duoduo', DuoDuo: 'duoduo',
  huban: 'huban', Huban: 'huban',
  muou: 'muou', MuOu: 'muou',
  // 带锁清单组C（127站）类别/等价映射：Pan* 八盘种 → 我的网盘（含全部 provider，
  // alias 在下方 Pan* 不支持分支之前命中）；盘搜/音乐/秒播/4K/动漫等按类别对齐
  // 内置站（内容与原站不同，沿用饭太硬先例），轮换目标避免多站同内容。
  PanAli: 'mypan', PanQuark: 'mypan', PanUC: 'mypan', PanBaidu: 'mypan', PanXunlei: 'mypan',
  PanGuangya: 'mypan', PanTianyi: 'mypan', Pan123: 'mypan',
  MiPan: 'soaihaiyin', KuLe: 'soaipansoo', Baiku: 'sokaka', QuPanSo: 'soaiqupanshe',
  SoAiAiPanSo: 'soaipansoo', SoAiQuanPan: 'soaihaiyin', Tiu6: 'soaipansoo',
  ChuXin: 'musicaikg', AiTingMusic: 'musicai163', Music24bit: 'musicaiwy',
  MusicAiTangDou: 'musicailunhui',
  Gulu: 'guazi', JianPian: 'rebo', JuZhi: 'wencai', JuXiaFan: 'bobo',
  Huashu: 'guazi', JumiTv: 'libvio', PianDi: 'libvio', K9580: 'sportaikanqiu',
  Sssp: 'duanjuxingya', HonHon: 'duanjuxingya', HuaHuo: 'rebo', LiuBai: 'guazi',
  KanJuAI: 'rebo', KanJu: 'rebo', DongPian: 'guazi', Wwys: 'wencai', ACFun: 'bilibili', Web1905: 'douban',
  KuaiYing: 'wogg', LaBi: 'muou', BanYunDao: 'huban', AiPan: 'guanying', Jike: 'zhinan4k',
  ShuangXing: 'duoduo', KKPan: 'pan123ziyuan', KaiFan: 'pianku', HuiSong: 'qwmkv',
  XieHui: 'woniu4k', ShangTou: 'yidong4k', TangPing: 'huban', LaiChuang: 'muou',
  BanDeng: 'wogg', DengFeng: 'jutou', DianYingYunJi: 'pan123ziyuan', VideoX: 'yidong4k',
  AnimeTsukimi: 'animexifan', AnimeBashi: 'animemodu', AnimeGiri: 'animeciyuancheng',
  AnimeGHG: 'animehuazi', AnimeAiGongHeGuo: 'animemodu',
  DaDun: 'animexifan', XingHui: 'animemodu', FanShu: 'animehuazi', XgAnime: 'animeciyuancheng',
  // 1.8.9 CatVodSpider 带锁清单：金牌另一类名 Glod→文采（与 Jpys 同站）；
  // 瓜瓜 NG 接口带签名盐在 JAR 内→瓜子类别等价；厂长/低端为 WordPress 站
  // （搜索人机验证/播放 AES 混淆）→秒播/片库类别等价；
  // Local 本地文件→我的网盘、Market 应用市场/Cookie 设置→配置中心（桌面已有对应功能）
  Glod: 'wencai', NG: 'guazi', ChangZhang: 'libvio', Ddrk: 'pianku',
  Local: 'mypan', Market: 'baseset', Cookie: 'baseset',
  // 1.9.0 CatVodSpider 全对照补齐（仓库 43 类逐一核对后剩余未映射）：
  // 网盘分享组件类（百度/夸克/天翼/UC/移动云盘及 Cloud 基类本身）→我的网盘，
  // 与 Pan* 八盘种同一先例；Introduce 公告/网盘 cookie 设置页→配置中心；
  // Mogg 网盘资源站（详情为分享链接）→木偶类别等价（与 Wogg 同类）。
  BaiDuPan: 'mypan', Quark: 'mypan', TianYi: 'mypan', UC: 'mypan',
  YiDongYun: 'mypan', Cloud: 'mypan', Introduce: 'baseset', Mogg: 'muou',
  // 非爬虫工具类（不继承 Spider，正常不会出现在配置里）：防御性登记，
  // 万一配置误引 csp_<工具类> 也不带锁，落到对应网盘/配置入口。
  BaiduDrive: 'mypan', Pan123Api: 'mypan', QuarkApi: 'mypan',
  TianyiApi: 'mypan', UCApi: 'mypan', YunDrive: 'mypan',
  Proxy: 'baseset', SimpleCookieJar: 'baseset'
};

// 旧版按题材把不同站点指向同一个后端，影片 ID、播放线路并不互通。
// 有原站接口就直接使用；仅有 Android 类名时，让用户选择已验证的同名站。
const NEEDS_SAME_NAME = new Set([
  'newcz', 'czsapp', 'auete', 't4', 'dm84', 'sixv', 'bttwoo', 'hmys', 'nmyswv',
  'app99', 'appsx', 'fy', 'aidj', 'kanqiu', 'livegz', 'alllive', 'tingshu275',
  'kkss', 'uuss', 'bpanso', 'xipan', 'seedhub', 'ygp'
]);

function declaredCms(site) {
  const raw = typeof site.ext === 'string' ? site.ext : site.ext?.api || site.ext?.url;
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return '';
  try {
    const u = new URL(raw);
    if (!u.username && !u.password && !u.search && !u.hash && /\/provide\/vod\/?$/i.test(u.pathname)) return u.href;
  } catch { /* 不能将站点首页、脚本或配置文件当成采集接口 */ }
  return '';
}

// 少数站点在订阅里换了类名或使用了 Python/JAR 入口，但桌面后端已有同名实现。
// 仅收录名称明确对应且实测可用的映射，避免把不相干站点接错。
const BACKEND_NAME_ALIAS = {
  '世界听书': 'bookaishijie',
  '天堂': 'wexaitiantang',
  '天堂app': 'wexaitiantang',
  '木偶4k': 'muou',
  '虎斑4k': 'huban',
  '花卷4k': 'huajuan',
  '移动4k': 'yidong4k',
  '指南4k': 'zhinan4k',
  '原盘4k': 'zhinan4k',
  '河马短剧': 'hema',
  '88看球': 'sportaikanqiu',
  '片单': 'douban'
};
// 站名别名键含分类后缀（世界听书/木偶4k），而 normalizeName 会剥后缀，
// 故别名查找同时试原始清洗名与剥后缀名。
function backendNameAlias(name) {
  const raw = String(name || '').toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  return BACKEND_NAME_ALIAS[raw] || BACKEND_NAME_ALIAS[normalizeName(name || '')];
}

// 订阅里的远程脚本已跟不上站点改版时，用随包语料覆盖同一站点。
const DRPY_LOCAL_OVERRIDES = {
  '音频dj音乐': 'dj',
  'dj音乐': 'dj'
};

function stripGuard(cls) {
  const m = /^(.+?)Guard$/i.exec(cls);
  return m ? m[1] : cls;
}

function resolveMaybeRelative(u, base) {
  try {
    return new URL(u, base).href;
  } catch (e) {
    return u;
  }
}

function resolveDrpySpecFromSite(site, baseUrl) {
  const api = typeof site.api === 'string' ? site.api.trim() : '';
  const ext = site.ext;
  const extStr = typeof ext === 'string' ? ext.trim()
    : (ext && typeof ext === 'object' && typeof ext.ext === 'string' ? ext.ext.trim()
      : (ext && typeof ext === 'object' && typeof ext.url === 'string' ? ext.url.trim() : ''));
  if (/^js:/i.test(api)) {
    return { kind: 'inline', code: api.slice(3), baseUrl };
  }
  const isJsFile = (x) => !!x && /\.js(\?|#|$)/i.test(x) && (/^https?:\/\//i.test(x) || x.startsWith('./') || x.startsWith('/'));
  // drpy convention: api names the ENGINE file (drpy2.min.js) while ext names the
  // actual spider source — prefer ext when both are .js urls.
  const candidates = isJsFile(extStr) ? [extStr, api] : [api, extStr].filter(isJsFile);
  const jsUrlCandidate = candidates[0];
  if (jsUrlCandidate) {
    return { kind: 'url', url: resolveMaybeRelative(jsUrlCandidate, baseUrl), baseUrl: resolveMaybeRelative(jsUrlCandidate, baseUrl) };
  }
  if (/^https?:\/\//i.test(api) && Number(site.type) === 3) {
    // type 3 with a bare http api: treat as spider js url (drpy convention)
    return { kind: 'url', url: api, baseUrl: api };
  }
  if (/^js:/i.test(extStr)) {
    return { kind: 'inline', code: extStr.slice(3), baseUrl };
  }
  return null;
}

async function probeBackend() {
  const now = Date.now();
  // 正缓存 60s / 负缓存仅 1.5s：引擎冷启动需 3~11s，若失败也缓存 60s，
  // 启动头几秒点一次内置站点会导致全站"不可用"整整一分钟（引擎早已就绪）
  const ttl = backendOkCache.ok ? 60000 : 1500;
  if (now - backendOkCache.at < ttl) return backendOkCache.ok;
  try {
    const r = await httpRequest(endpoints.backendUrl.replace(/\/$/, '') + '/health', { timeout: 3000, allowLoopback: true });
    backendOkCache = { at: now, ok: r.statusCode === 200 };
  } catch (e) {
    backendOkCache = { at: now, ok: false };
  }
  return backendOkCache.ok;
}

// 直播类 jar（JustLive/OttLive 等）的 ext 形态各异：单个列表地址（可能无
// .m3u/.txt 后缀）、多个地址分隔串、JSON 数组/对象。统一提取 http(s) 地址
// 交直播引擎解析（m3u/txt/json 列表它都认）。加密串提不出地址则返回空。
function liveExtUrls(ext) {
  const urls = [];
  const push = v => {
    if (typeof v !== 'string') return;
    for (const m of v.matchAll(/https?:\/\/[^\s"'<>\[\]{},;]+/g)) {
      const u = m[0].replace(/[.)]+$/, '');
      if (!urls.includes(u)) urls.push(u);
    }
  };
  const walk = (v, depth) => {
    if (depth > 3 || urls.length >= 20) return;
    if (typeof v === 'string') {
      const t = v.trim();
      if (/^[[{]/.test(t)) { try { return walk(JSON.parse(t), depth + 1); } catch {} }
      return push(t);
    }
    if (Array.isArray(v)) return v.forEach(x => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      for (const k of ['url', 'urls', 'list', 'live', 'lives', 'source', 'sources', 'api'])
        if (k in v) walk(v[k], depth + 1);
    }
  };
  walk(ext, 0);
  return urls.slice(0, 20);
}

function resolveSiteEngine(site, baseUrl, localDir) {
  const api = typeof site.api === 'string' ? site.api.trim() : '';
  const type = Number(site.type);

  const unsupported = (reason) => ({ engine: 'unsupported', ok: false, reason });

  if (api === PANSEARCH_API) {
    try {
      normalizePanSearchConfig(site.ext);
      return { engine: PANSEARCH_API, ok: true };
    } catch (e) {
      return unsupported(`网盘资源配置无效：${e.message}`);
    }
  }
  if (type === 4 && api) return { engine: 'live', ok: true };
  if ((type === 0 || type === 1) && /^https?:\/\//i.test(api)) return { engine: 'cms', ok: true };
  if (type === 3 || /^csp_/i.test(api)) {
    // Absolute Python URLs would otherwise be interpreted as JavaScript.
    if (type === 3 && /\.py(?:[?#]|$)/i.test(api)) {
      const named = backendNameAlias(site.name);
      if (named) return { engine: 'backend', ok: true, alias: named };
      const python = pythonSpec(api, baseUrl) || localPythonSpec(api, localDir);
      if (python) return { engine: 'python', ok: true, python };
      return unsupported('Python 规则需要公网 HTTP(S) 脚本地址，或把配置 JSON 与 py 文件夹放同一目录后重新导入本地文件');
    }
    const drpySpec = type === 3 ? resolveDrpySpecFromSite(site, baseUrl) : null;
    const rawName = String(site.name || '').toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
    const overrideKey = DRPY_LOCAL_OVERRIDES[rawName] || DRPY_LOCAL_OVERRIDES[normalizeName(site.name || '')];
    if (overrideKey) {
      const entry = getCorpusRegistry().byNorm.get(overrideKey);
      if (entry) return { engine: 'drpy', ok: true, drpy: { kind: 'corpus', file: entry.file, baseUrl: '' }, corpus: true };
    }
    if (drpySpec) return { engine: 'drpy', ok: true, drpy: drpySpec };
    if (/^csp_/i.test(api)) {
      const cls0 = api.slice(4);
      const cls = stripGuard(cls0);
      // 换皮重打包常见类名后缀（嗷呜 aowu 订阅的 *Amns 等）：后缀会让
      // 内置等价映射（AppYs/PANSOO/CSP_ALIAS）整体落空，全部掉进 jar
      // 运行时（加固包在桌面端必炸）。剥后缀后再各查一遍
      const stripped = stripGuard(cls.replace(/(?:amnsv2|amns)$/i, ''));
      const needsSameName = NEEDS_SAME_NAME.has(stripped.toLowerCase());
      if (needsSameName) {
        const cmsBase = declaredCms(site);
        if (cmsBase) return { engine: 'cms', ok: true, cmsBase };
      }
      if (/^AppYsV2$/i.test(cls) || /^AppYsV2$/i.test(stripped)) return { engine: 'appys', ok: true, version: 2 };
      if (/^AppYsV3$/i.test(cls) || /^AppYsV3$/i.test(stripped)) return { engine: 'appys', ok: true, version: 3 };
      // 通用 App 引擎族（AppDrama/AppQi/AppGet/bridge）：ext 形态决定走哪条
      // 适配（见 adapters 对应 EngineCall），必须在下方 liveExtUrls 分支之前
      // 判定——这些 ext 里也有 http 地址（主机发现 txt 等），不能被直播引擎抢走。
      // 判定函数缺失（adapters 未就绪）时跳过，落回原有不支持路径，不抛错。
      const decatEarly = cls.replace(/^HB/i, '').replace(/CAT$/i, '');
      const clsCore = decatEarly.replace(/(?:amnsv2|amns)$/i, '');
      // AppDrama/AppDrama2：ext 带 appName/publicKey/dataKey 等签名参数才可走
      if (/^AppDrama2?$/i.test(clsCore) &&
          typeof isAppDramaExt === 'function' && isAppDramaExt(site.ext)) {
        return { engine: 'appdrama', ok: true };
      }
      // AppQi：ext 给主机（直连或发现 txt）+ dataKey，appqiExtInfo 能解析才走
      if (/^AppQi$/i.test(clsCore) && typeof appqiExtInfo === 'function') {
        const info = appqiExtInfo(site.ext);
        if (info) {
          const prefix = info && typeof info === 'object' && typeof info.prefix === 'string' && info.prefix
            ? info.prefix : undefined;
          return { engine: 'appqi', ok: true, ...(prefix && { appqiPrefix: prefix }) };
        }
      }
      // AppGet/getapp 通用 App 引擎：ext 给主机发现 txt 或直连主机，
      // 后端是苹果CMS，解析主机后走 CMS 引擎（见 adapters appgetEngineCall）。
      // ext 为加密串（摸鱼儿形态）时无地址可解析，明确报不支持原因；
      // ext 带 dataKey 的是 AppQi 协议变体（getappapi 前缀），走 appqi 引擎。
      if (/^AppGet$/i.test(clsCore) || /^getapp$/i.test(clsCore)) {
        // dataKey 可见（dict 或 JSON 串）的 ext 不可能是加密串，先判它
        const extObj = site.ext && typeof site.ext === 'object' ? site.ext
          : (typeof site.ext === 'string' ? tryJsonParse(site.ext.trim()) : null);
        if (extObj && typeof extObj === 'object' && extObj.dataKey) {
          return { engine: 'appqi', ok: true, appqiPrefix: 'getappapi' };
        }
        if (typeof isEncryptedAppGetExt === 'function' && isEncryptedAppGetExt(site.ext)) {
          return unsupported(`该站点 ext 为加密串（${api}），主机与密钥都在安卓 JAR 内，Windows 版暂不支持`);
        }
        if (appgetExtUrl(site.ext)) return { engine: 'appget', ok: true };
      }
      // bridge 族（NiuLai/App88/AppUn/AppGhg/App3Q）：加密 ext 解出主机后
      // 走通用桥接适配；bridgeSiteInfo 解不出（非空才走）则落回不支持。
      // App3Q 的 dict ext（host/finger/sk…）同样经 bridgeSiteInfo 归一（site=mh）。
      if (/^(?:NiuLai|App88|AppUn|AppGhg|App3Q)$/i.test(clsCore) &&
          typeof bridgeSiteInfo === 'function' && bridgeSiteInfo(site)) {
        return { engine: 'bridge', ok: true };
      }
      if (CSP_PANSOO.has(cls) || CSP_PANSOO.has(cls0) || CSP_PANSOO.has(stripped)) return { engine: 'pansoo', ok: true };
      // Ai/New 前缀变体（AiNewWoggGuard、AiNewHuaJuan 等）：剥前缀后再查映射
      const deprefixed = cls.replace(/^(?:wex|live|ai|new)+/i, '');
      // 小虎斑 CAT 包：csp_HB<类名>CAT / csp_<类名>CAT，剥 HB 前缀与 CAT 后缀
      const decat = cls.replace(/^HB/i, '').replace(/CAT$/i, '');
      const decatDeprefixed = decat.replace(/^(?:wex|live|ai|new)+/i, '');
      const aliasCI = (name) => {
        if (!name) return undefined;
        if (CSP_ALIAS[name]) return CSP_ALIAS[name];
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(CSP_ALIAS)) if (k.toLowerCase() === lower) return v;
        return undefined;
      };
      let alias = aliasCI(cls) || aliasCI(cls0) || aliasCI(stripped) || aliasCI(deprefixed) || aliasCI(decat) || aliasCI(decatDeprefixed);
      if (!alias && /appv7$/i.test(decat)) {
        // AppV7 系列靠 ext.config 或站名区分（大师/师兄/粉猪/追剧/柚子/太奇/黄人）；
        // 不能一律映射大师兄，否则粉猪等站打开的是别人的内容。
        const cfg = site.ext && typeof site.ext === 'object' ? site.ext.config : '';
        alias = { AppV7Dsx: 'appv7dashixiong', AppV7Fz: 'appv7fenzhu', AppV7Zjdr: 'appv7zhuijudaren',
          AppV7Xyz: 'appv7xiaoyouzi', AppV7Mtq: 'appv7mengtaiqi', AppV7Xhr: 'appv7xiaohuangren' }[cfg]
          || { '大师': 'appv7dashixiong', '师兄': 'appv7dashixiong', '粉猪': 'appv7fenzhu',
               '追剧': 'appv7zhuijudaren', '柚子': 'appv7xiaoyouzi', '太奇': 'appv7mengtaiqi',
               '黄人': 'appv7xiaohuangren', '零七': 'appv7linglingqi', '闲鱼': 'appv7xianyu',
               '小柠檬': 'appv7xiaoningmeng', '小狮子': 'appv7xiaoshizi' }[normalizeName(site.name || '')];
      }
      if (alias) return { engine: 'backend', ok: true, alias };
      // MacCMS HTML 站：嘀嗒（ext.site 给地址）/打工人/在线之家/异世界动漫/七喜影视（类名默认域名，
      // 可多域名逐个试）。专用适配：CMS 接口优先、HTML 解析兜底。
      const maccmsBases = /^Dida$/i.test(decatDeprefixed) ? [didaBase(site.ext)].filter(Boolean)
        : /^DaGongRen$/i.test(decatDeprefixed) ? ['https://dagongren1.com', 'https://dagongrenyy.com']
        : /^Zxzj$/i.test(decatDeprefixed) ? ['https://www.zxzjhd.com', 'https://www.zxzj.one']
        : /^Ysj$/i.test(decatDeprefixed) ? ['https://www.dmmiku.com']
        : /^QxiTv$/i.test(decatDeprefixed) ? ['https://www.7xi.tv']
        // 55影视 W55Movie：MacCMS 站（源码默认域名 55flix.com，/voddetail//vodplay/ 结构）
        : /^W55Movie$/i.test(decatDeprefixed) ? ['https://55flix.com']
        : null;
      if (maccmsBases && maccmsBases.length) {
        return { engine: 'dida', ok: true, maccmsBases };
      }
      // PornHub：无语料等价，专用适配（ext.host 给当前域名）
      if (/^pornhub$/i.test(decatDeprefixed)) {
        const host = site.ext && typeof site.ext === 'object' && /^https?:\/\//i.test(site.ext.host || '')
          ? String(site.ext.host).replace(/\/+$/, '') : 'https://cn.pornhub.com';
        return { engine: 'pornhub', ok: true, maccmsBases: [host] };
      }
      // Porntrex / XVideos：用户 Java 爬虫的 JS 改写（ext.host/cookie 透传）
      if (/^porntrex$/i.test(decatDeprefixed)) return { engine: 'porntrex', ok: true };
      if (/^xvideos?$/i.test(decatDeprefixed)) return { engine: 'xvideos', ok: true };
      if (/^PornZooVideos?$/i.test(decatDeprefixed)) return { engine: 'PornZooVideos', ok: true };
      // 1.9.7 用户 Java 爬虫改写：YouJizz/SpankBang/RedTube/xHamster
      // （csp_Youjizz 等，Guard 变体经 stripped/decatDeprefixed 同样命中）
      if (/^youjizz$/i.test(decatDeprefixed)) return { engine: 'youjizz', ok: true };
      if (/^spankbang$/i.test(decatDeprefixed)) return { engine: 'spankbang', ok: true };
      if (/^redtube$/i.test(decatDeprefixed)) return { engine: 'redtube', ok: true };
      if (/^xhamster$/i.test(decatDeprefixed)) return { engine: 'xhamster', ok: true };
      // 类名与语料同站但站名带盘种后缀对不上（盘他|139Pan→盘Ta、雷鲸|189Pan→雷鲸小站）
      const corpusByClass = { panta: '盘Ta', leijing: '雷鲸小站', av18: '18av', madou: '麻豆社', heiliao: '黑料不打烊', caoliu: '草榴社区',
        // 新版6v（csp_Xb6v/csp_New6v，剥 New 前缀后为 6v）：语料 6V新版为同站
        // （xb6v.com），此前误接片库类别等价，片库资源接口启用人机验证后详情为空
        xb6v: '6V新版', new6v: '6V新版', '6v': '6V新版',
        // 夸克吧 KuaKeBa：WordPress 夸克分享资源站→语料夸克社类别等价（内容不同）
        kuakeba: '夸克社',
        // MusicAiIKtv 小写为 musicaiiktv（双 i）；单 i 拼法一并登记防变体
        hdmoli: 'HDmoli', musicaiiktv: '点歌欢唱', musicaiktv: '点歌欢唱', maiduidui: 'TVB云播' }[decatDeprefixed.toLowerCase()];
      if (corpusByClass) {
        const entry = matchCorpusSite(corpusByClass);
        if (entry) {
          // 当前域名在 ext.host 或 ext.site（数组取 [0]、字符串直接用，如
          // 茉莉 HDmoli 的 ext.site[0] 覆盖语料里的旧域名）
          const extSite = site.ext && typeof site.ext === 'object'
            ? (Array.isArray(site.ext.site) ? site.ext.site[0] : site.ext.site) : '';
          const hostCand = site.ext && typeof site.ext === 'object' && /^https?:\/\//i.test(site.ext.host || '')
            ? site.ext.host
            : (typeof extSite === 'string' && /^https?:\/\//i.test(extSite) ? extSite : '');
          const hostOverride = hostCand ? String(hostCand).replace(/\/+$/, '') : '';
          return { engine: 'drpy', ok: true, corpus: true,
            drpy: { kind: 'corpus', file: entry.file, baseUrl: '', ...(hostOverride && { hostOverride }) } };
        }
      }
      // 直播类 jar（JustLive/OttLive 等）：ext 里的直播列表地址直接走直播
      // 引擎。类名带 Live 时地址可无 .m3u/.txt 后缀、可是多地址/JSON 形态；
      // 非直播类名仍只认明确的 m3u/txt 地址，避免误抢普通站。
      const liveUrls = liveExtUrls(site.ext);
      if (liveUrls.length && (/live/i.test(decat) ||
          /\.(?:m3u8?|txt)(?:[?#]|$)/i.test(liveUrls[0]))) {
        return { engine: 'live', ok: true, liveUrl: liveUrls[0], liveUrls };
      }
      // JustLive/OttLive 无 ext 或加密 ext 提不出列表地址：接后端直播转点播
      // （类别等价），不再显示锁；有地址时上面已走直播引擎用其自带列表。
      if (/^(?:justlive|ottlive)$/i.test(decat)) {
        return { engine: 'backend', ok: true, alias: 'livetovod' };
      }
      // 采集类 jar（cms10 等）：ext 就是苹果CMS 接口地址，直接走 CMS 引擎
      const extStr = typeof site.ext === 'string' ? site.ext.trim() : '';
      if (/^https?:\/\//i.test(extStr) && /api\.php|provide\/vod/i.test(extStr)) {
        return { engine: 'cms', ok: true, cmsBase: extStr };
      }
      if (/^Pan(?:Quark|UC|Baidu|Ali|Xunlei|Tianyi|123|Guangya)$/i.test(stripped)) {
        return unsupported(`该站点依赖安卓网盘组件（${api}），当前内置引擎没有对应入口`);
      }
      const normalizedName = normalizeName(site.name || '');
      const namedAlias = backendNameAlias(site.name);
      if (namedAlias) return { engine: 'backend', ok: true, alias: namedAlias };
      // local JS-equivalent from the vendored corpus (zero-install substitution)
      const corpusName = /^Push$/i.test(stripped) ? '推送' : (site.name || '');
      const brand = normalizeName(corpusName.replace(/^[^\p{L}\p{N}]+/u, '').split(/[┃|｜]/)[0]);
      const corpusMatch = needsSameName
        ? getCorpusRegistry().byNorm.get(brand === '新6v' ? '6v新版' : brand)
        : matchCorpusSite(corpusName);
      if (corpusMatch) {
        return { engine: 'drpy', ok: true, drpy: { kind: 'corpus', file: corpusMatch.file, baseUrl: '' }, corpus: true };
      }
      if (needsSameName) {
        return { ...unsupported('该站点只提供安卓规则，当前订阅没有可直接使用的 Windows 接口。'), needsAlternate: true };
      }
      if (/^XBPQ$/i.test(stripped) || /^PQ$/i.test(decat)) {
        if (isXbpqConfig(site.ext)) return { engine: 'xbpq', ok: true };
        return unsupported('该 XBPQ 源缺少列表或播放规则，Windows 版暂不支持');
      }
      return unsupported(`该站点依赖安卓 JAR 爬虫（${api}），Windows 版暂不支持`);
    }
    const corpusMatch = matchCorpusSite(site.name || '');
    if (corpusMatch) {
      return { engine: 'drpy', ok: true, drpy: { kind: 'corpus', file: corpusMatch.file, baseUrl: '' }, corpus: true };
    }
    const namedAlias = backendNameAlias(site.name);
    if (namedAlias) return { engine: 'backend', ok: true, alias: namedAlias };
    return unsupported('无法识别的站点接口格式');
  }
  if ((type === 0 || type === 1) && !/^https?:\/\//i.test(api)) {
    return unsupported('采集站点缺少有效的 api 地址');
  }
  return unsupported(`站点类型 type=${site.type ?? '?'} 暂不支持`);
}

/* ================================================================
 * Source registry
 * ================================================================ */
const sources = new Map(); // srcUrl -> state
const sourceInflight = new Map(); // srcUrl -> Promise<state>
const SOURCE_KEEP = 5;

/* ---- 常驻资源回收 ----
 * drpy worker 每站一个线程且预载 crypto-js：280 个 corpus 站全量点过就是
 * 280 个常驻线程。空闲超 10 分钟的 worker 定期回收（下次调用会自动重建）。
 * dispatchExtSpider 结果缓存只增不删：500 条上限 + TTL 清扫。 */
const DRPY_WORKER_IDLE_MS = 10 * 60e3;
function janitorSweep() {
  const now = Date.now();
  for (const st of sources.values()) {
    if (!st || !st.drpyWorkers) continue;
    for (const [key, rec] of st.drpyWorkers) {
      if (rec.pending && rec.pending.size > 0) { rec.lastUsed = now; continue; }
      if (rec.lastUsed && now - rec.lastUsed > DRPY_WORKER_IDLE_MS) {
        st.drpyWorkers.delete(key);
        try { rec.worker.terminate(); } catch (e) {}
      }
    }
  }
  const c = dispatchExtSpider._cache;
  if (c && c.size) {
    for (const [k, v] of c) if (now - v.at > 120000) c.delete(k);
    if (c.size > 500) {
      const ks = [...c.entries()].sort((a, b) => a[1].at - b[1].at);
      for (let i = 0; i < ks.length - 400; i++) c.delete(ks[i][0]);
    }
  }
}
if (typeof setInterval === 'function') {
  const t = setInterval(janitorSweep, 5 * 60e3);
  if (t.unref) t.unref();
}

function buildState(srcUrl, config, warnings, localDir) {
  const baseUrl = (() => {
    try { return new URL('.', srcUrl).href; } catch (e) { return srcUrl; }
  })();
  const sites = Array.isArray(config.sites) ? config.sites.filter((s) => s && typeof s === 'object') : [];

  // dedupe keys (wild configs repeat keys); keep the original key for config_raw
  const seen = new Set();
  for (const s of sites) {
    if (!s.key) s.key = String(s.name || Math.random().toString(36).slice(2, 8));
    s._origKey = String(s.key);
    let k = String(s.key);
    let i = 2;
    while (seen.has(k)) k = `${s.key}_${i++}`;
    s.key = k;
    seen.add(k);
  }

  const livesEntries = Array.isArray(config.lives) ? config.lives : [];
  const state = {
    url: srcUrl,
    baseUrl,
    config,
    headerRules: headerRulesFromConfig(config),
    sites,
    byKey: new Map(),
    livesPromise: null,
    livesGroups: null,
    drpyWorkers: new Map(), // siteKey -> worker record
    appysCache: new Map(),  // siteKey -> resolved bases
    createdAt: Date.now()
  };

  if (livesEntries.length) {
    sites.unshift({
      key: '__lives__',
      name: '📺 直播',
      type: 4,
      api: '_lives',
      searchable: 1,
      _ext: true, _engine: 'live', _ok: true, _virtualLives: true
    });
  }

  let playable = 0;
  let unsupportedCount = 0;
  for (const s of sites) {
    s._extSrc = srcUrl; // bind each site to its owning config (frontend routing)
    s._headerRules = state.headerRules;
    if (s._virtualLives) { playable++; state.byKey.set(s.key, s); continue; }
    const r = resolveSiteEngine(s, baseUrl, localDir);
    s._ext = true;
    s._engine = r.engine;
    s._ok = !!r.ok;
    s._reason = r.reason || '';
    delete s._alias;
    delete s._extCmsBase;
    delete s._needsAlternate;
    if (r.alias) s._alias = r.alias;
    if (r.cmsBase) s._extCmsBase = r.cmsBase;
    if (r.liveUrl) s._liveUrl = r.liveUrl;
    if (r.liveUrls) s._liveUrls = r.liveUrls;
    if (r.maccmsBases) s._maccmsBases = r.maccmsBases;
    if (r.appqiPrefix) s._appqiPrefix = r.appqiPrefix;
    if (r.needsAlternate) s._needsAlternate = true;
    if (r.corpus) s._corpus = true;
    if (r.drpy) s._drpy = r.drpy;
    if (r.python) s._python = r.python;
    if (r.version) s._appysVersion = r.version;
    if (s._ok) playable++; else unsupportedCount++;
    state.byKey.set(String(s.key), s);
  }

  state.stats = { total: sites.length, playable, unsupported: unsupportedCount, hasLives: livesEntries.length > 0 };
  state.warnings = warnings;
  return state;
}

// 后台更新不能终止正在解析的旧 Worker。最后一个调用结束后再回收。
function retire(state) {
  if (!state) return;
  state.retired = true;
  if (!state.activeCalls) { killStateWorkers(state); closePython(state); }
}

function setSource(srcUrl, fresh) {
  retire(sources.get(srcUrl));
  sources.delete(srcUrl);
  sources.set(srcUrl, fresh);
  if (sources.size > SOURCE_KEEP) {
    const oldest = sources.keys().next().value;
    retire(sources.get(oldest));
    sources.delete(oldest);
  }
  // 订阅可能已更换接口，旧详情和直链不能继续沿用。
  for (const [key, hit] of dispatchExtSpider._cache || []) {
    if (hit.source === srcUrl) dispatchExtSpider._cache.delete(key);
  }
  return fresh;
}

async function getSource(srcUrl, force = false, background = false) {
  const st = sources.get(srcUrl);
  if (srcUrl === CORPUS_URL) return st && !force ? st : setSource(srcUrl, buildCorpusSourceState());
  if (srcUrl.startsWith('local://')) {
    // 本地文件导入的源：配置内容在渲染层本机存储，加载时经 config_local 注入
    if (st) return st;
    throw new Error('本地源尚未加载，请在主界面重新选择该源（配置内容保存在本机）');
  }
  const now = Date.now();
  if (!force && st && (now - st.createdAt < CONFIG_CACHE_MS || now < st.retryAt)) return st;
  if (srcUrl.startsWith('tvbox-local://')) {
    if (!readLocalConfig) throw Error('未初始化本地源');
    return setSource(srcUrl, buildState(srcUrl, readLocalConfig(srcUrl), []));
  }

  // 已可用的订阅到期后，播放和搜索直接使用上次成功的配置，单独刷新一次。
  // 手动刷新仍等待最新结果，失败时保留已有配置并返回错误。
  let pending = sourceInflight.get(srcUrl);
  if (!pending) {
    pending = fetchTVBoxConfig(srcUrl).then(({ config, warnings }) => {
      const fresh = buildState(srcUrl, config, warnings);
      if (!fresh.sites.length) {
        if (st?.sites.length) throw new Error('源站返回空配置，已保留上次可用的站点');
        return fresh;
      }
      return setSource(srcUrl, fresh);
    }).catch(err => {
      if (st) {
        st.retryAt = Date.now() + 30000;
        console.warn('[Source] 订阅刷新失败，继续使用上次可用配置:', err && (err.message || err.name) || String(err));
      }
      throw err;
    }).finally(() => sourceInflight.delete(srcUrl));
    sourceInflight.set(srcUrl, pending);
  }
  if (!force && st && background) {
    pending.catch(() => {});
    return st;
  }
  return pending;
}

/* ================================================================
 * Backend alias proxy (csp_* -> built-in nodejs spiders)
 * ================================================================ */
async function backendProxyCall(site, action, payload) {
  // upstreams rate-limit back-to-back SEARCHES on the same spider (a search
  // right after a previous search gets hung until their ~15s timeout). Only
  // searches are throttled — detail/play calls (browsing, episode switching)
  // must stay instant.
  if (action === 'search') {
    const SPIDER_MIN_GAP = 8000;
    const last = backendProxyCall._last || (backendProxyCall._last = new Map());
    const k = site._alias + ':' + action;
    const wait = SPIDER_MIN_GAP - (Date.now() - (last.get(k) || 0));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    last.set(k, Date.now());
  }
  // 引擎未就绪时先等待（最多 ~12s）而不是立即报错——冷启动 3~11s 内
  // 点击内置站点应表现为"稍等即出内容"
  let ok = await probeBackend();
  if (!ok) {
    for (let i = 0; i < 5 && !ok; i++) {
      await new Promise(r => setTimeout(r, 2500));
      ok = await probeBackend();
    }
  }
  if (!ok) throw new Error('本地引擎尚未就绪（正在启动，稍候重试）');
  const body = JSON.stringify(payload || {});
  const r = await httpRequest(`${endpoints.backendUrl.replace(/\/$/, '')}/spider/${site._alias}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    timeout: site._alias === 'push' ? 55000 : 25000,
    allowLoopback: true
  });
  const obj = tryJsonParse(r.body.toString('utf8'));
  if (obj === undefined) throw new Error(`内置爬虫返回异常 (HTTP ${r.statusCode})`);
  // 后端 5xx 时 body 形如 {error:'Internal Server Error', message:'115 Cookie 未配置…'}：
  // 抛出 message（真实原因）而非返回对象——否则播放器只显示泛化的 error 字段
  if (obj && obj.error) throw new Error(String(obj.message || obj.error));
  return obj;
}

/* ================================================================
 * Dispatcher
 * ================================================================ */
const ACTIONS = new Set(['init', 'home', 'category', 'detail', 'play', 'search']);

// 语料中的网盘规则会在 vod_play_pan 保留原分享，有的订阅直接把分享页用作选集。
// 只将分享交给本地引擎，外部脚本不接触网盘凭据或已签名的播放地址。
function aliEpisode(id) {
  if (typeof id !== 'string' || !id.startsWith('eyJ')) return false;
  return tryJsonParse(Buffer.from(id, 'base64').toString())?.providerId === 'ali';
}

// 选集本身是未解析的网盘分享链接（如 6V新版的夸克链接）时，交给本地引擎
// push 详情转成可播选集；阿里分享还可能只出现在 vod_play_pan（语料盘规则
// 保留原分享），沿用既有展开。已解析线路原样保留，分享选集被解析结果替换；
// 解析失败且无其他线路时明确报错并带回分享链接供复制，不假装可播。
const PAN_SHARE_RE = /(?:pan\.quark\.cn|drive\.uc\.cn|pan\.baidu\.com|(?:alipan|aliyundrive)\.com|cloud\.189\.cn|yun\.139\.com|115\.com|123(?:684|865|912|592|pan)\.(?:com|cn)|xunlei\.com|guangyapan\.com|mypikpak\.com)\/(?:s|share|123pan)\//i;
async function expandAliShares(result, push = backendProxyCall) {
  const vod = result?.list?.[0];
  if (!vod || result.error) return result;
  const links = new Set(String(vod.vod_play_pan || '').split('$$$').map(s => s.trim()).filter(s => sharePattern.test(s)));
  const names = String(vod.vod_play_from || '').split('$$$');
  const groups = String(vod.vod_play_url || '').split('$$$');
  const keep = [];
  for (const [index, group] of groups.entries()) {
    const episodes = group.split('#').filter(ep => {
      const id = ep.slice(ep.indexOf('$') + 1).trim();
      if (!PAN_SHARE_RE.test(id)) return !!id;
      links.add(id);
      return false;
    });
    if (episodes.length) keep.push([names[index] || '线路' + (index + 1), episodes.join('#')]);
  }
  if (!links.size) return result;
  let detail;
  try {
    detail = await push({ _alias: 'push' }, 'detail', { id: [...links].slice(0, 3) });
  } catch (e) {
    if (!keep.length) {
      return { error: '网盘分享解析失败：' + ((e && e.message) || e) + '。可复制分享链接手动打开',
        shareUrl: [...links][0] };
    }
  }
  const resolved = detail?.list?.[0];
  if (resolved?.vod_play_url) keep.push([resolved.vod_play_from, resolved.vod_play_url]);
  if (!keep.length) {
    return { error: (detail?.msg || '网盘分享未解析出可播放文件') + '。可复制分享链接手动打开',
      shareUrl: [...links][0] };
  }
  vod.vod_play_from = keep.map(line => line[0]).join('$$$');
  vod.vod_play_url = keep.map(line => line[1]).join('$$$');
  return result;
}

async function resolvePlayResult(state, result, payload) {
  if (!result || result.error || typeof result.url !== 'string') {
    return result;
  }
  const parsers = state.config.parses || [];
  const explicit = result.parse === true || Number(result.parse) === 1 || !!result.jx || result.needParse === true;
  if (!parseService.shouldResolve(result.url, { explicit, parses: parsers })) return result;
  const resolved = await parseService.resolvePlayUrl(result.url, {
    parses: parsers,
    flag: payload?.flag,
    prefer: result.parseName || result.parser,
    headers: result.header || result.headers || {},
    headerRules: state.headerRules || []
  });
  if (!resolved.ok) {
    if (!explicit && parsers.length && !parseService.isLikelyPage(result.url)) {
      return { ...result, parseAttempts: resolved.attempts };
    }
    return {
      ...result,
      url: '',
      error: resolved.error,
      parseAttempts: resolved.attempts
    };
  }
  return {
    ...result,
    url: resolved.url,
    direct: resolved.direct,
    parseName: resolved.parseName,
    parseAttempts: resolved.attempts
  };
}

async function dispatchExtSpider(srcUrl, key, action, payload, abortToken, refresh = false) {
  // short-lived result cache: episode switching and re-opening a recently
  // watched item skip the multi-second upstream resolution entirely。
  // search 不缓存（时效性强，重复搜索必须实时）；play/detail 保留短期缓存
  const CACHE_TTL = { play: 120000, detail: 60000 };
  let __cacheKey = null;
  if (CACHE_TTL[action]) {
    dispatchExtSpider._cache = dispatchExtSpider._cache || new Map();
    // 缓存键必须含 pg：搜索/分类按页翻页时缺 pg 会 60s 内返回第 1 页缓存
    const ck = JSON.stringify([srcUrl, key, action, payload?.id, payload?.wd, payload?.flag, payload?.pg, payload?.extend]);
    const hit = dispatchExtSpider._cache.get(ck);
    if (refresh) dispatchExtSpider._cache.delete(ck);
    if (!refresh && hit && Date.now() - hit.at < CACHE_TTL[action] && !(abortToken && abortToken.stopped)) return hit.val;
    __cacheKey = ck;
  }
  const exec = async () => {
    if (!ACTIONS.has(action)) return { error: '未知操作: ' + action };
    let state;
    try {
      state = await getSource(srcUrl, false, true);
    } catch (e) {
      return { error: '加载配置源失败: ' + ((e && e.message) || e) };
    }
    const site = state.byKey.get(String(key));
    if (!site) return { error: '站点不存在（配置源可能已更新），请重新加载源' };

    const __stash = (val) => {
      if (__cacheKey && !state.retired && val && !val.error) {
        if (action === 'play' && !val.url) return val;
        // 详情无选集不缓存：站点偶发限流/反爬变体会产出 metadata-only 详情
        // （实测同片半小时内忽有忽无），缓存住会让 60s 内的重试拿到同一份
        // 坏结果，播放器直接判死「没有可用线路」
        if (action === 'detail') {
          const v0 = val && Array.isArray(val.list) && val.list[0];
          // 阿里云盘扫码或退出后，重新打开应立即切换试看与账号线路。
          if (!v0 || !v0.vod_play_url || String(v0.vod_play_from).includes('阿里云盘')) return val;
        }
        dispatchExtSpider._cache.set(__cacheKey, { at: Date.now(), val, source: srcUrl });
      }
      return val;
    };
    if (abortToken && abortToken.stopped) return { error: '客户端已取消' };
    state.activeCalls = (state.activeCalls || 0) + 1;
    try {
      if (action === 'play' && aliEpisode(payload?.id)) {
        return await backendProxyCall({ _alias: 'push' }, 'play', payload);
      }
      if (action === 'detail' && sharePattern.test(payload?.id)) {
        return __stash(await backendProxyCall({ _alias: 'push' }, 'detail', payload));
      }
      let result;
      switch (site._engine) {
        case 'cms': {
          // 仅公开线路的批量详情可以命中，直接返回，避免延长为普通详情缓存的 60 秒。
          const prepared = action === 'detail' && preparedDetail(site, payload, refresh);
          if (prepared) return prepared;
          result = await cmsEngineCall(site, action, payload || {});
          break;
        }
        case 'appys': result = await appysEngineCall(state, site, action, payload || {}); break;
        case 'appget': result = await appgetEngineCall(state, site, action, payload || {}); break;
        case 'appdrama': result = await appdramaEngineCall(state, site, action, payload || {}); break;
        case 'appqi': result = await appqiEngineCall(state, site, action, payload || {}, site._appqiPrefix); break;
        case 'bridge': result = await bridgeEngineCall(state, site, action, payload || {}); break;
        case 'dida': result = await didaEngineCall(site, action, payload || {}); break;
        case 'pornhub': result = await pornhubEngineCall(site, action, payload || {}); break;
        case 'porntrex': result = await porntrexEngineCall(site, action, payload || {}); break;
        case 'xvideos': result = await xvideosEngineCall(site, action, payload || {}); break;
        case 'PornZooVideos': result = await PornZooVideosEngineCall(site, action, payload || {}); break;
        case 'youjizz': result = await youjizzEngineCall(site, action, payload || {}); break;
        case 'spankbang': result = await spankbangEngineCall(site, action, payload || {}); break;
        case 'redtube': result = await redtubeEngineCall(site, action, payload || {}); break;
        case 'xhamster': result = await xhamsterEngineCall(site, action, payload || {}); break;
        case 'drpy': result = await drpyEngineCall(state, site, action, payload || {}); break;
        case 'python': result = await pythonEngineCall(site, action, payload || {}, abortToken); break;
        case 'backend': result = await backendProxyCall(site, action, payload || {}); break;
        case 'pansoo': result = await pansooEngineCall(action, payload || {}); break;
        case 'pansearch': result = await pansearchEngineCall(site, action, payload || {}); break;
        case 'xbpq': result = await xbpqEngineCall(state, site, action, payload || {}); break;
        case 'live': result = await livesEngineCall(state, site, action, payload || {}, { refresh }); break;
        default:
          result = { error: site._reason || 'Windows 版暂不支持该站点' };
      }
      if (action === 'detail' && !['backend', 'pansoo', 'pansearch'].includes(site._engine)) {
        result = await expandAliShares(result);
      }
      if (action === 'play') result = await resolvePlayResult(state, result, payload || {});
      return __stash(result);
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    } finally {
      state.activeCalls--;
      if (state.retired && !state.activeCalls) { killStateWorkers(state); closePython(state); }
    }
  };
  // 并发合并：同一 detail/play 的重复请求（双击/多窗口）共享同一个执行
  // ——否则每个都完整跑一遍多秒级的上游解析（PanSoo 的 push 解析在
  // 会话饥饿时单次可达 55s，重复请求等于翻倍）
  if (__cacheKey) {
    dispatchExtSpider._inflight = dispatchExtSpider._inflight || new Map();
    // 同一时刻的刷新不能加入正在复用批量结果的点击请求，也不能跨片名命中。
    const callKey = action === 'detail' && sources.get(srcUrl)?.byKey.get(String(key))?._engine === 'cms'
      ? JSON.stringify([__cacheKey, refresh, payload?.vod_name, payload?.openAttempt]) : __cacheKey;
    const inflight = dispatchExtSpider._inflight.get(callKey);
    if (inflight) return inflight;
    const p = exec().finally(() => dispatchExtSpider._inflight.delete(callKey));
    dispatchExtSpider._inflight.set(callKey, p);
    return p;
  }
  return exec();
}

/* ================================================================
 * HTTP endpoint handlers (main/server.js)
 * ================================================================ */
function writeJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function handleConfigEndpoint(_req, res, srcUrl, force, sitesOnly = false) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl, force === '1');
    // Kick off lives collection but don't let a slow live server block the
    // dropdown: cap the wait, collection continues in the background.
    if (!sitesOnly) await Promise.race([
      getLives(state),
      new Promise((r) => setTimeout(r, 6000))
    ]);
    return writeJson(res, 200, {
      config: {
        sites: state.sites,
        lives: state.config.lives || [],
        parses: state.config.parses || []
      },
      stats: state.stats,
      warnings: state.warnings || []
    });
  } catch (e) {
    return writeJson(res, 200, { error: (e && e.message) || String(e) });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        req.destroy();
        return reject(new Error('请求体过大'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleSpiderEndpoint(req, res, srcUrl, key, action) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 src 参数' });
  let payload = {};
  try {
    const text = await readBody(req);
    if (text) payload = tryJsonParse(text) || {};
  } catch (e) { /* empty body is fine */ }
  const abortToken = { stopped: false };
  // 用 res 的 close 判定客户端断开：req 的 'close' 在 body 读完的
  // nextTick 即触发（Node 24 语义），监听挂上时事件早已错过——旧写法
  // 是死代码，弃掉的搜索会一直占用 drpy 槽位并打满上游
  res.on('close', () => { if (!res.writableEnded) abortToken.stopped = true; });
  const refresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
  const out = await dispatchExtSpider(srcUrl, key, action, payload, abortToken, refresh);
  if (!res.destroyed && !res.writableEnded) writeJson(res, 200, out);
  else if (!res.writableEnded) { try { res.end(); } catch (e) {} }
}

async function handleParseEndpoint(req, res, srcUrl, action) {
  try {
    const configParses = async () => {
      if (!srcUrl) return [];
      try { return (await getSource(srcUrl))?.config?.parses || []; } catch { return []; }
    };
    if (action === 'reset-stats') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      parseService.resetStats();
      return writeJson(res, 200, { ok: true });
    }
    if (action === 'add') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      const body = tryJsonParse(await readBody(req)) || {};
      const parses = parseService.addParse(body, await configParses());
      return writeJson(res, 200, { parses, sampleTarget: parseService.SAMPLE_TARGET });
    }
    if (action === 'remove') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      const body = tryJsonParse(await readBody(req)) || {};
      if (!body.url) return writeJson(res, 400, { error: '缺少 url' });
      const parses = parseService.removeParse(body.url, await configParses());
      return writeJson(res, 200, { parses, sampleTarget: parseService.SAMPLE_TARGET });
    }
    if (action === 'test') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      const body = tryJsonParse(await readBody(req)) || {};
      if (!body.url) return writeJson(res, 400, { error: '缺少 url' });
      if (body.target && !/^https?:\/\//i.test(String(body.target))) {
        return writeJson(res, 400, { error: '测试目标需要是 http(s):// 播放页地址' });
      }
      const state = srcUrl ? await getSource(srcUrl) : null;
      const result = await parseService.testParse(body.url, body.target, {
        parses: state?.config?.parses || [],
        headerRules: state?.headerRules || [],
        timeout: body.timeout
      });
      return writeJson(res, 200, result);
    }
    if (action === 'resolve') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      const body = tryJsonParse(await readBody(req)) || {};
      if (!body.url) return writeJson(res, 400, { error: '缺少 url' });
      const state = srcUrl ? await getSource(srcUrl) : null;
      const result = await parseService.resolvePlayUrl(body.url, {
        parses: state?.config?.parses || [],
        flag: body.flag,
        prefer: body.prefer,
        headers: body.header || body.headers || {},
        headerRules: state?.headerRules || [],
        timeout: body.timeout
      });
      return writeJson(res, 200, result);
    }
    if (action === 'list') {
      const state = srcUrl ? await getSource(srcUrl) : null;
      return writeJson(res, 200, {
        parses: parseService.listParses(state?.config?.parses || []),
        sampleTarget: parseService.SAMPLE_TARGET
      });
    }
    return writeJson(res, 404, { error: '未知解析操作' });
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}

function liveGroupIndex(groups, groupRef) {
  const raw = String(groupRef ?? '').trim();
  if (!raw) return -1;
  const tagged = /^g(\d+)$/i.exec(raw);
  if (tagged) return Number(tagged[1]);
  if (/^\d+$/.test(raw)) return Number(raw);
  return groups.findIndex(item => item.name === raw);
}

function liveEntriesForGroup(groups, groupRef) {
  const index = liveGroupIndex(groups, groupRef);
  const targets = index >= 0 && groups[index] ? [groups[index]] : groups;
  const entries = [];
  for (const target of targets) {
    for (const channel of target.channels || []) {
      const lines = Array.isArray(channel.lines) && channel.lines.length
        ? channel.lines
        : [{ url: channel.url, source: target.name, headers: {} }];
      for (const line of lines) {
        entries.push(line);
        if (entries.length >= liveHealth.MAX_URLS) return entries;
      }
    }
  }
  return entries;
}

function liveHealthReport(groups, groupRef, limit = 160) {
  const selectedIndex = liveGroupIndex(groups, groupRef);
  const targets = selectedIndex >= 0 && groups[selectedIndex]
    ? [[selectedIndex, groups[selectedIndex]]]
    : groups.map((group, index) => [index, group]);
  const maxChannels = Math.max(1, Math.min(Number(limit) || 160, 400));
  const summary = { channels: 0, lines: 0, ok: 0, fail: 0, unknown: 0 };
  let knownChannels = 0;
  let includedChannels = 0;
  const reportGroups = [];

  for (const [index, group] of targets) {
    const channels = [];
    for (const channel of group.channels || []) {
      knownChannels++;
      if (includedChannels >= maxChannels) continue;
      includedChannels++;
      const ordered = liveHealth.rankEntries(channelLines(channel));
      const lines = ordered.map((line, lineIndex) => {
        const health = liveHealth.healthFor(line.url, line.headers);
        const fresh = !!health && liveHealth.isFresh(health);
        const status = !fresh ? 'unknown' : health.ok ? 'ok' : 'fail';
        summary.lines++;
        summary[status]++;
        return {
          source: String(line.source || '').trim() || `线路${lineIndex + 1}`,
          status,
          ...(fresh ? {
            ms: health.ms,
            ...(Number.isFinite(health.height) ? { height: health.height } : {}),
            ...(Number.isFinite(health.bandwidth) ? { bandwidth: health.bandwidth } : {}),
            ...(health.error ? { error: health.error } : {})
          } : {})
        };
      });
      const status = lines.some(line => line.status === 'ok')
        ? 'ok'
        : lines.some(line => line.status === 'unknown') ? 'unknown' : 'fail';
      channels.push({
        name: channel.name,
        ...(channel.logo ? { logo: channel.logo } : {}),
        status,
        lines
      });
    }
    reportGroups.push({
      index,
      ref: `g${index}`,
      name: group.name,
      channels
    });
  }

  summary.channels = includedChannels;
  return {
    groupIndex: selectedIndex,
    groups: reportGroups,
    summary,
    truncated: includedChannels < knownChannels,
    totalChannels: knownChannels
  };
}

async function handleLiveEndpoint(req, res, srcUrl, action) {
  try {
    if (action === 'health') {
      return writeJson(res, 200, { health: liveHealth.snapshot() });
    }
    if (action === 'clear') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      return writeJson(res, 200, { health: liveHealth.clear() });
    }
    if (action === 'report') {
      if (!srcUrl) return writeJson(res, 400, { error: '缺少 src 参数' });
      const state = await getSource(srcUrl);
      const requestUrl = new URL(req.url, 'http://localhost');
      return writeJson(res, 200, liveHealthReport(
        await getLives(state),
        requestUrl.searchParams.get('group')
      ));
    }
    if (action === 'probe') {
      if (req.method !== 'POST') return writeJson(res, 405, { error: '请求方法不支持' });
      const body = tryJsonParse(await readBody(req)) || {};
      let entries = Array.isArray(body.urls) ? body.urls : [];
      if (!entries.length && srcUrl) {
        const state = await getSource(srcUrl);
        entries = liveEntriesForGroup(await getLives(state), body.group);
      }
      await liveHealth.probe(entries, {
        force: body.force === true,
        timeout: body.timeout,
        maxUrls: body.maxUrls
      });
      return writeJson(res, 200, { health: liveHealth.snapshot() });
    }
    return writeJson(res, 404, { error: '未知直播操作' });
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}

/** Unannotated config for /api/ext/config_raw — strips our internal
 *  fields, restores original keys, drops the web-only virtual lives site. */
function buildPlainConfig(state) {
  const sites = state.sites
    .filter((s) => !s._virtualLives)
    .map((s) => {
      const out = {};
      for (const [k, v] of Object.entries(s)) {
        if (k.startsWith('_')) continue;
        out[k] = k === 'key' ? (s._origKey || v) : v;
      }
      return out;
    });
  return { ...state.config, sites };
}

async function handleConfigRawEndpoint(_req, res, srcUrl) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl);
    const plain = buildPlainConfig(state);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(JSON.stringify(plain));
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}

/** 内置 JS 语料库信息（原 /api/ext/dex_bridge 的 GET 分支，桥移除后保留语料计数） */
function handleCorpusInfoEndpoint(_req, res) {
  let corpusCount = 0;
  try { corpusCount = getCorpusRegistry().entries.length; } catch (e) {}
  return writeJson(res, 200, { corpusCount, corpusUrl: CORPUS_URL });
}

/** Merged m3u playlist of a source's lives, for external players (VLC etc). */
async function handleLivesM3uEndpoint(_req, res, srcUrl) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl);
    const groups = await getLives(state);
    const lines = ['#EXTM3U'];
    for (const g of groups) {
      for (const ch of g.channels) {
        lines.push(`#EXTINF:-1 group-title="${g.name.replace(/"/g, '')}" tvg-logo="${ch.logo || ''}",${ch.name}`);
        lines.push(liveHealth.rankEntries(channelLines(ch))[0]?.url || ch.url);
      }
    }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(lines.join('\n'));
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}


/** 多仓导入：返回 {urls:[{name,url}]}，非多仓返回空数组 */
async function handleWarehouseEndpoint(_req, res, srcUrl) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const urls = await fetchWarehouseList(srcUrl);
    return writeJson(res, 200, { urls });
  } catch (e) {
    return writeJson(res, 200, { error: (e && e.message) || String(e) });
  }
}

/** 本地文件导入（中文名.json）：渲染层把本机保存的配置 POST 过来注入引擎 */
async function handleLocalConfigEndpoint(req, res) {
  try {
    const text = await readBody(req);
    const body = tryJsonParse(text) || {};
    const name = String(body.name || '本地源.json');
    const config = body.config;
    if (!config || typeof config !== 'object' || (!Array.isArray(config.sites) && !Array.isArray(config.lives))) {
      return writeJson(res, 200, { error: '本地文件不是有效的 TVBox 配置（缺少 sites/lives）' });
    }
    const srcUrl = 'local://' + name;
    // localDir 只来自用户导入文件时记录的目录；相对 .py 仅在此目录内解析
    const localDir = typeof body.localDir === 'string' && body.localDir ? body.localDir : undefined;
    const state = buildState(srcUrl, config, [], localDir);
    const prev = sources.get(srcUrl);
    if (prev && prev !== state) killStateWorkers(prev);
    sources.set(srcUrl, state);
    await Promise.race([getLives(state), new Promise((r) => setTimeout(r, 6000))]);
    return writeJson(res, 200, {
      config: { sites: state.sites, lives: state.config.lives || [], parses: state.config.parses || [] },
      stats: state.stats,
      warnings: state.warnings || []
    });
  } catch (e) {
    return writeJson(res, 200, { error: (e && e.message) || String(e) });
  }
}

module.exports = {
  init,
  httpRequest,
  fetchTVBoxConfig,
  parseConfigBuffer,
  cleanJsonText,
  dispatchExtSpider,
  handleConfigEndpoint,
  handleSpiderEndpoint,
  handleParseEndpoint,
  handleLiveEndpoint,
  handleConfigRawEndpoint,
  handleCorpusInfoEndpoint,
  handleLivesM3uEndpoint,
  handleWarehouseEndpoint,
  handleLocalConfigEndpoint,
  parseM3UChannels,
  parseTxtChannels,
  liveHealth,
  parseService,
  _internal: { buildState, resolveSiteEngine, getLives, collectLiveGroups, getSource, buildPlainConfig, liveHealthReport, expandAliShares, aliEpisode }
};
