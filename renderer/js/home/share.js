import { $, el, openModal, closeModal, bindOverlayClose, debounce, toast } from '../ui.js';
import { playShare } from '../player-context.js';

// ===================== 分享链接直接播放 =====================
// 后端内置 push（推送）站点：POST /api/spider/push/detail 传分享链接 → 解析网盘文件 → play 播放。
// 这里负责从用户粘贴的任意文本中提取分享链接与提取码，并按网盘类型把提取码拼进链接
// （各网盘解析器只从链接串中读提取码，格式需与后端正则匹配）。
const SHARE_PROVIDERS = [
  { id: 'quark', name: '夸克网盘', re: /https?:\/\/pan\.quark\.cn\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'uc', name: 'UC网盘', re: /https?:\/\/drive\.uc\.cn\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'baidu', name: '百度网盘', re: /https?:\/\/pan\.baidu\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'query' },
  { id: 'ali', name: '阿里云盘', re: /^https?:\/\/(?:www\.)?(?:alipan|aliyundrive)\.com\/s\/[\w-]+/i, codeStyle: 'query' },
  { id: 'pan115', name: '115网盘', re: /https?:\/\/(?:www\.)?(?:(?:115|anxia)\.com|115cdn\.com)\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'hash' },
  { id: 'pan123', name: '123网盘', re: /https?:\/\/(?:www\.)?(?:123(?:684|865|912|592|pan)\.(?:com|cn)|[A-Za-z0-9]+\.share\.[A-Za-z0-9.-]+)\/(?:s|123pan)\/[\w-]+/i, codeStyle: 'query' },
  { id: 'pan189', name: '天翼云盘', re: /https?:\/\/(?:cloud\.189\.cn|content\.21cn\.com)\/[^\s<>"'[\]()（）【】、。，；：！？]+/i, codeStyle: 'query' },
  { id: 'new139', name: '移动云盘', re: /https?:\/\/(?:yun\.139\.com|caiyun\.139\.com|share-kd-njs\.yun\.139\.com)\/[^\s<>"'[\]()（）【】、。，；：！？]+/i, codeStyle: 'query' },
  { id: 'guangya', name: '光鸭网盘', re: /https?:\/\/(?:www\.)?guangyapan\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'thunder', name: '迅雷云盘', re: /https?:\/\/pan\.xunlei\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'query' }
];
const SHARE_DIRECT_RE = /https?:\/\/[^\s<>"'[\]()（）【】、。，；：！？]+\.(?:mp4|mkv|m3u8|mov|ts|webm)(?:\?[^\s<>"'[\]()（）【】]*)?/i;
const SHARE_CODE_RE = /(?:提取码|访问码|密码|pwd|passcode|receive_code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})\b/i;
const SHARE_URL_RE = /https?:\/\/[^\s<>"'[\]()（）【】、。，；：！？《》“”‘’…—]+/gi;

/**
 * 从粘贴文本提取分享信息。
 * @returns {{kind:'pan'|'direct', provider:string, providerName:string, url:string, code:string, finalUrl:string}|null}
 */
function extractShareInfo(text) {
  text = String(text || '');
  const urls = (text.match(SHARE_URL_RE) || [])
    .map(u => u.replace(/[，。；、,.;:！？!?）)】'"！？.,;]+$/g, ''))
    .filter(Boolean);
  // 两轮扫描：优先网盘分享链接，其次视频直链
  for (const raw of urls) {
    const provider = SHARE_PROVIDERS.find(p => p.re.test(raw));
    if (provider) {
      let code = extractShareCode(text, raw);
      return {
        kind: 'pan', provider: provider.id, providerName: provider.name,
        url: raw, code,
        finalUrl: appendShareCode(provider, raw, code)
      };
    }
  }
  for (const raw of urls) {
    if (SHARE_DIRECT_RE.test(raw)) {
      return { kind: 'direct', provider: 'direct', providerName: '视频直链', url: raw, code: '', finalUrl: raw };
    }
  }
  return null;
}

function extractShareCode(text, url) {
  // 链接自身已带提取码参数时直接取用；否则从文本里找
  const inUrl = url.match(/[?&#](?:pwd|share_pwd|password|passcode|receive_code|accessCode)=([A-Za-z0-9]{4,8})/i);
  if (inUrl) return inUrl[1];
  const m = text.match(SHARE_CODE_RE);
  return m ? m[1] : '';
}

/** 按后端各网盘解析器接受的格式，把提取码拼进链接 */
function appendShareCode(provider, url, code) {
  if (!code || !provider.codeStyle) return url;
  if (/([?&#])(?:pwd|share_pwd|password|passcode|receive_code|accessCode)=/i.test(url)) return url;   // 已带
  const sep = provider.codeStyle === 'hash' ? '#'
    : (url.includes('?') ? '&' : '?');
  return `${url}${sep}pwd=${code}`;
}

function openSharePlayModal() {
  openModal($('#sharePlayOverlay'));
  setTimeout(() => $('#sharePlayInput').focus(), 60);
  updateSharePreview();
}

function updateSharePreview() {
  const box = $('#sharePlayPreview');
  const info = extractShareInfo($('#sharePlayInput').value);
  box.innerHTML = '';
  if (!info) {
    box.classList.remove('ok', 'err');
    box.textContent = $('#sharePlayInput').value.trim() ? '未识别到可播放的分享链接' : '等待粘贴分享内容…';
    $('#btnSharePlayGo').disabled = true;
    return;
  }
  box.classList.add('ok');
  box.classList.remove('err');
  const kids = [
    el('span', { class: 'sp-provider' }, info.providerName),
    el('span', { class: 'sp-url' }, info.finalUrl)
  ];
  if (info.code) kids.push(el('span', { class: 'sp-code' }, `提取码 ${info.code}`));
  box.append(...kids);
  $('#btnSharePlayGo').disabled = false;
}

$('#btnSharePlay').addEventListener('click', openSharePlayModal);
$('#btnCloseSharePlay').addEventListener('click', () => closeModal($('#sharePlayOverlay')));
bindOverlayClose($('#sharePlayOverlay'));
$('#btnSharePlayCancel').addEventListener('click', () => closeModal($('#sharePlayOverlay')));
$('#sharePlayInput').addEventListener('input', debounce(updateSharePreview, 200));
$('#btnSharePlayPaste').addEventListener('click', async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (t) { $('#sharePlayInput').value = t; updateSharePreview(); }
  } catch (e) { toast('读取剪贴板失败，请手动粘贴', 'err'); }
});
$('#btnSharePlayGo').addEventListener('click', () => {
  const info = extractShareInfo($('#sharePlayInput').value);
  if (!info) { toast('未识别到分享链接', 'err'); return; }
  closeModal($('#sharePlayOverlay'));
  $('#sharePlayInput').value = '';
  updateSharePreview();
  playShare({ vodId: info.finalUrl, vodName: '分享播放·' + info.providerName });
  toast(`正在打开：${info.providerName}`, 'ok');
});
