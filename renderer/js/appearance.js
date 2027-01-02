/** 三个窗口共用外观。每套方案单独记住用户对间距、配色和布局的调整。 */
import * as store from './store.js';

export const STYLES = {
  cinema:  { name:'暮色影院', desc:'宽幅焦点 · 橙红', accent:'#ff8158', cardW:152, gap:18, radius:12 },
  journal: { name:'松间画报', desc:'顶部导航 · 纸面片单', accent:'#196449', cardW:162, gap:20, radius:5, light:true },
  ocean:   { name:'深海蓝', desc:'顶部导航 · 冰蓝', accent:'#68c7ff', cardW:138, gap:13, radius:7, compact:true },
};
const KEYS = ['cardW','gap','radius','bg','accent','view','showSub','hoverLift','anim','spotlight','autoRotate','showShelf'];
const DEFAULT_SKIN = 'cinema';
export const supportsSpotlight = ap => ap.view === 'poster' && !STYLES[ap.skin].compact;
export function defaults(skin = DEFAULT_SKIN) {
  const {cardW,gap,radius} = STYLES[skin];
  return { skin, cardW, gap, radius, accent:'', bg:'default', view:'poster',
    showSub:true, hoverLift:true, anim:true, spotlight:true, showShelf:false,
    autoRotate:!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches };
}
export const AP_ACCENTS = [
  { v:'', name:'风格默认色' }, { v:'#4f9cff', name:'蓝' }, { v:'#22c3a6', name:'青' },
  { v:'#3ddc97', name:'绿' }, { v:'#fb923c', name:'橙' }, { v:'#f472b6', name:'粉' },
  { v:'#f87171', name:'红' }, { v:'#fbbf24', name:'金' }
];
function normalize(skin, raw) {
  const base = defaults(skin);
  const out = {...base};
  for (const key of KEYS) if (typeof raw?.[key] === typeof base[key]) out[key] = raw[key];
  if (!['light','default','black'].includes(out.bg)) out.bg = 'default';
  if (!/^#[a-f0-9]{6}$/i.test(out.accent)) out.accent = '';
  if (out.view !== 'list') out.view = 'poster';
  for (const [k,min,max] of [['cardW',110,280],['gap',6,28],['radius',0,20]]) {
    out[k] = Math.max(min, Math.min(max, out[k]));
  }
  return out;
}
export function getAppearanceState({migrate=false}={}) {
  const raw = store.getAppearance() || {};
  const presets = {};
  for (const id of Object.keys(STYLES)) {
    if (raw.presets?.[id]) presets[id] = normalize(id, raw.presets[id]);
  }
  // 旧版未标注风格或风格已下架时，优先恢复用户保存过的影院偏好。
  const valid = Object.hasOwn(STYLES,raw.skin);
  const skin = valid ? raw.skin : Object.keys(raw).length ? 'cinema' : DEFAULT_SKIN;
  const state = {...normalize(skin,valid ? raw : presets[skin]),presets};
  const stale = Object.keys(raw.presets || {}).some(id=>!Object.hasOwn(STYLES,id));
  if (migrate && (stale || (!valid && Object.keys(raw).length))) store.saveAppearance(state);
  return state;
}
export function switchStyle(current,skin) {
  if (!Object.hasOwn(STYLES,skin) || current.skin===skin) return current;
  const presets = {...current.presets,[current.skin]:normalize(current.skin,current)};
  return {...normalize(skin,presets[skin]),presets};
}

export function defaultAccent(ap) {
  if (ap.bg==='light') return ap.skin==='journal' ? '#196449' : '#1768be';
  if (ap.bg==='black' && ap.skin==='journal') return '#87dec2';
  return STYLES[ap.skin].accent;
}
export function onAccentText(hex) {
  const [r,g,b] = hex.slice(1).match(/../g).map(v=>{
    const n = parseInt(v,16)/255;
    return n<=0.04045 ? n/12.92 : ((n+0.055)/1.055)**2.4;
  });
  // 选择与实色按钮对比度较高的前景，临界亮度附近使用纯黑。
  const luminance = .2126*r+.7152*g+.0722*b;
  if (luminance <= .18) return '#fff';
  return luminance < .21 ? '#000' : '#131415';
}

let currentBar;
export function applyAppearance(ap) {
  const r = document.documentElement.style;
  r.setProperty('--card-w',ap.cardW+'px');
  r.setProperty('--card-gap',ap.gap+'px');
  r.setProperty('--card-radius',ap.radius+'px');
  const body=document.body;
  const dimPlayer = ap.bg==='default' && body.classList.contains('player-window');
  const acc = ap.accent || (dimPlayer ? '#38e0b2' : defaultAccent(ap));
  r.setProperty('--accent',acc);
  const foreground = onAccentText(acc);
  r.setProperty('--on-accent',foreground);
  // 浅色背景上的亮色自定义主题（反之亦然）只用于实色底，文字和焦点环向正文色靠拢。
  const light = ap.bg==='light' || (!dimPlayer && !!STYLES[ap.skin].light && ap.bg==='default');
  const weak = light === (foreground !== '#fff');
  r.setProperty('--ink-weight', weak ? '34%' : '70%');
  r.setProperty('--accent-soft','color-mix(in srgb, '+acc+' 14%, transparent)');
  body.dataset.skin=ap.skin;
  const b=body.classList;
  b.toggle('ap-list',ap.view==='list');
  b.toggle('ap-bg-light', light);
  b.toggle('ap-bg-black',ap.bg==='black');
  b.toggle('hide-sub',!ap.showSub);
  b.toggle('no-lift',!ap.hoverLift);
  b.toggle('no-anim',!ap.anim);
  b.toggle('has-feature',ap.spotlight && supportsSpotlight(ap));
  const bar = dimPlayer ? 'playerDark' : ap.bg==='default' ? ap.skin : ap.bg;
  if (currentBar!==bar && window.tvboxNative?.setTitleBarTheme) {
    currentBar=bar;
    window.tvboxNative.setTitleBarTheme(bar).catch(()=>{currentBar=null;});
  }
}

export function saveAndBroadcastAppearance(ap) {
  if (!store.saveAppearance(ap)) return false;
  store.broadcast('appearance-changed',{});
  return true;
}
export function initAppearanceSync() {
  applyAppearance(getAppearanceState());
  store.onBroadcast(({type})=>{
    if (type==='appearance-changed') applyAppearance(getAppearanceState());
  });
}
