'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const qr = require('./alipan-qr.cjs');
const sharePattern = /^https?:\/\/(?:www\.)?(?:alipan|aliyundrive)\.com\/s\/([\w-]+)(?:\/folder\/([\w-]+))?(?=$|[/?#\s（(])/i;
const video = /\.(?:mp4|mkv|mov|avi|m4v|webm|ts|m2ts|flv|wmv|rmvb|mpg|mpeg)$/i;
const mediaHeaders = { Referer: 'https://www.alipan.com/' };
const idPattern = /^[\w-]{1,128}$/;

function parseShare(value) {
  const text = String(value || '').trim().replace(/&amp;/gi, '&');
  const match = sharePattern.exec(text);
  if (!match) return null;
  const pwd = /[?&#](?:pwd|password|share_pwd|passcode|receive_code|accessCode)=([\w-]{1,64})/i.exec(text)
    || /(?:提取码|访问码|密码|pwd|passcode)\s*[:：=]?\s*([a-z0-9]{4,8})\b/i.exec(text);
  return { share_id: match[1], parent_file_id: match[2] || 'root', share_pwd: pwd?.[1] || '' };
}

// 盘搜接口有时单独返回提取码。链接里已有的密码优先。
function withPassword(url, password) {
  const share = parseShare(url);
  const pwd = String(password || '').trim();
  if (!share || share.share_pwd || !/^[\w-]{4,8}$/.test(pwd)) return url;
  const link = new URL(url);
  link.searchParams.set('pwd', pwd);
  return link.href;
}

// 上游消息可能含账号、文件名或令牌，仅向引擎报告错误类别。
function failure(code = '', status) {
  if (/Share.*(?:Pwd|Password)/i.test(code)) return Error('阿里云盘提取码缺失或错误');
  if (/ShareLink|ShareExpired|ShareCancelled/i.test(code)) return Error('阿里云盘分享已失效或已取消');
  if (/Quota|SpaceNotEnough/i.test(code)) return Error('阿里云盘空间不足，请清理后重试');
  if (/ShareToken/i.test(code)) return Error('阿里云盘分享凭据过期，请重新打开分享');
  if (status === 401 || /AccessToken|RefreshToken|Invalid_?Grant/i.test(code)) {
    return Object.assign(Error('阿里云盘登录已失效，请重新登录'), { code: 'ALI_AUTH' });
  }
  if (status === 429 || /TooManyRequests/i.test(code)) return Error('阿里云盘请求过于频繁，请稍后再试');
  if (status === 403 || /Forbidden|Device|Signature/i.test(code)) return Error('阿里云盘未授权此操作，请检查账号和分享权限');
  return Error('阿里云盘请求失败' + (status ? ' HTTP ' + status : ''));
}

async function post(path, body, headers = {}) {
  const url = path === '/v2/account/token' ? 'https://auth.aliyundrive.com' : 'https://api.aliyundrive.com';
  let response, data;
  try {
    response = await fetch(url + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { ...mediaHeaders, Origin: 'https://www.alipan.com', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
    data = await response.json();
  } catch (e) {
    if (e.name === 'TimeoutError') throw Error('阿里云盘请求超时');
    if (!response) throw Error('阿里云盘网络连接失败');
  }
  if (!response.ok || !data || data.code) throw failure(data?.code, response.status);
  return data;
}

async function shareHeaders(share_id, share_pwd) {
  const { share_token } = await post('/v2/share_link/get_share_token', { share_id, share_pwd });
  if (!share_token) throw Error('未获取到阿里云盘分享凭据');
  return { 'x-share-token': share_token };
}

function listPage(share_id, parent_file_id, marker, headers) {
  return post('/adrive/v2/file/list_by_share', {
    share_id, parent_file_id, marker, limit: 100, order_by: 'name', order_direction: 'ASC'
  }, headers);
}

const isVideo = file => file.type === 'file' && (file.category === 'video' || video.test(file.name));

async function listVideos({ share_id, share_pwd, parent_file_id }) {
  const headers = await shareHeaders(share_id, share_pwd);
  const folders = new Map([[parent_file_id, '']]);
  const files = new Map();
  const deadline = Date.now() + 40000;
  let pages = 0;
  for (const [parent, prefix] of folders) {
    let marker = '';
    const seen = new Set();
    do {
      if (seen.has(marker)) throw Error('阿里云盘分页异常');
      if (++pages > 500 || Date.now() > deadline) throw Error('阿里云盘分享过大，请打开具体子目录的链接');
      seen.add(marker);
      const page = await listPage(share_id, parent, marker, headers);
      for (const file of page.items || []) {
        if (!file.name || !idPattern.test(file.file_id || '')) continue;
        const name = prefix + file.name;
        if (file.type === 'folder' && !folders.has(file.file_id)) {
          folders.set(file.file_id, name + '/');
        } else if (isVideo(file)) {
          files.set(file.file_id, {
            id: file.file_id, name, size: file.size,
            playToken: { pwd: share_pwd, parent, marker, drive: file.drive_id }
          });
        }
      }
      marker = page.next_marker;
    } while (marker);
  }
  if (!files.size) throw Error('阿里云盘分享不含视频');
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  return [...files.values()].sort((a, b) => collator.compare(a.name, b.name));
}

function media(url, format) {
  if (!URL.canParse(url) || new URL(url).protocol !== 'https:') throw Error('阿里云盘未返回可播放地址');
  return { url, headers: mediaHeaders, format };
}

async function streamVideo(ids, headers, preview) {
  const path = preview ? '/adrive/v2/file/get_video_preview_play_info_by_share' : '/v2/file/get_video_preview_play_info';
  const quality = ['LD', 'SD', 'HD', 'FHD', 'QHD', 'UHD', '4K'];
  for (let attempt = 0; attempt < 3; attempt++) {
    const { video_preview_play_info: info } = await post(path, {
      ...ids, category: 'quick_video', template_id: '', get_preview_url: preview, url_expire_sec: 14400
    }, headers);
    const tasks = [...(info?.quick_video_list || []), ...(info?.live_transcoding_task_list || [])];
    const ready = tasks.filter(t => (!t.status || t.status === 'finished') && (t.url || (preview && t.preview_url)));
    ready.sort((a, b) => quality.indexOf(b.template_id) - quality.indexOf(a.template_id));
    const best = ready.find(t => t.url) || ready[0];
    if (best) return media(best.url || best.preview_url, 'm3u8');
    if (!tasks.some(t => /running|pending|queued/i.test(t.status))) {
      throw Error(preview ? '此分享不支持试看，请登录阿里云盘后播放' : '阿里云盘未提供完整转码，请尝试原画线路');
    }
    if (attempt < 2) await delay(1500);
  }
  throw Error('阿里云盘正在转码，请稍后再试');
}

// 同一目录中的同名文件不覆盖，已转存的视频可跨进程复用。
async function findChild(drive_id, parent_file_id, name, headers) {
  let marker = '';
  const seen = new Set();
  do {
    if (seen.has(marker)) throw Error('阿里云盘分页异常');
    seen.add(marker);
    const page = await post('/adrive/v3/file/list', { drive_id, parent_file_id, marker, limit: 100 }, headers);
    const found = page.items?.find(item => item.name === name);
    if (found) return found;
    marker = page.next_marker;
  } while (marker);
}

async function folder(drive_id, parent_file_id, name, headers) {
  let item = await findChild(drive_id, parent_file_id, name, headers);
  if (!item) item = await post('/adrive/v2/file/createWithFolders', {
    drive_id, parent_file_id, name, type: 'folder', check_name_mode: 'refuse'
  }, headers);
  if (!item.file_id || item.type !== 'folder') throw Error('阿里云盘无法创建转存目录');
  return item.file_id;
}

async function saveVideo(share_id, file_id, token, share, { drive_id, headers }) {
  // 选集来自客户端。重新核对分享页，只允许转存该页列出的视频，不能传入文件夹。
  const page = await listPage(share_id, token.parent, token.marker, share);
  const file = page.items?.find(f => f.file_id === file_id && isVideo(f));
  if (!file) throw Error('阿里云盘分享内容已变化，请重新打开分享');
  const root = await folder(drive_id, 'root', 'TVBox Win', headers);
  const target = await folder(drive_id, root, share_id + '-' + token.parent, headers);
  const saved = await findChild(drive_id, target, file.name, headers);
  if (saved) {
    if (saved.type !== 'file' || saved.size !== file.size) throw Error('阿里云盘转存目录已有同名文件，请先检查');
    return saved.file_id;
  }
  const { responses } = await post('/adrive/v4/batch', {
    resource: 'file', requests: [{
      id: '0', method: 'POST', url: '/file/copy', headers: { 'Content-Type': 'application/json' },
      body: { share_id, file_id, to_drive_id: drive_id, to_parent_file_id: target, auto_rename: false, overwrite: false }
    }]
  }, { ...headers, ...share });
  const result = responses?.[0];
  if (!result?.body?.file_id || result.status >= 400) throw failure(result?.body?.code, result?.status);
  return result.body.file_id;
}

class AliPan {
  id = 'ali';
  name = '阿里云盘';
  capabilities = { transcode: true };
  pending = new Map();
  qrVersion = 0;

  constructor({ credentials }) {
    this.credentials = credentials;
  }

  supports(url) { return !!parseShare(url); }
  credential() { return this.credentials.getCredential(this.id, 'refreshtoken'); }

  async setCredential(value) {
    this.qrVersion++;
    clearTimeout(this.refreshTimer);
    this.session = this.failed = this.refreshing = null;
    await this.credentials.setCredential(this.id, 'refreshtoken', value.trim());
  }

  async startQr() {
    const version = ++this.qrVersion;
    return { version, ...await qr.startQr() };
  }

  async pollQr(id, tasks) {
    const task = tasks.get(id);
    const active = () => tasks.get(id) === task && task.version === this.qrVersion;
    const expired = qr.terminal('expired', '二维码已过期，请重新扫码');
    if (task?.provider !== this.id) return expired;
    if (!active()) {
      tasks.delete(id);
      return expired;
    }
    // 重复轮询共享一次手机确认，不能用同一份凭据换取两次令牌。
    if (!task.polling) {
      task.polling = qr.pollQr(task, async refresh => {
        if (!active()) throw Error('扫码已取消');
        await this.login(refresh, active);
      }).then(result => {
        if (!active()) return expired;
        if (result.terminal) tasks.delete(id);
        return result;
      }).finally(() => { task.polling = null; });
    }
    return task.polling;
  }

  async status() {
    const refresh = await this.credential();
    if (!refresh) return { configured: false, login: false, state: '未配置，仅可试看' };
    // 重启后第一次读取账号状态时恢复会话。短期内不反复请求失败的凭据。
    if (this.failed?.refresh !== refresh || this.failed.retryAt <= Date.now()) {
      try {
        await this.account();
        return { configured: true, login: true, state: '已登录' };
      } catch { /* 状态页保持可用，允许用户重新扫码或清除 */ }
    }
    const invalid = this.failed?.invalid;
    return { configured: true, login: false, pending: !invalid,
      state: invalid ? '登录已失效，请重新扫码' : '暂时无法验证，稍后重试' };
  }

  async resolveShare(url) {
    const share = parseShare(url);
    if (!share) throw Error('无效的阿里云盘分享链接');
    const files = await listVideos(share);
    const preview = !await this.credential();
    return { id: share.share_id, files, preview };
  }

  async account() {
    const refresh = await this.credential();
    if (!refresh) throw Error('请先登录阿里云盘');
    if (this.session?.refresh === refresh && this.session.until > Date.now()) return this.session;
    if (this.refreshing?.refresh !== refresh) {
      const pending = { refresh };
      this.refreshing = pending;
      pending.promise = this.login(refresh).catch(error => {
        if (this.refreshing === pending) {
          const invalid = error.code === 'ALI_AUTH';
          this.failed = { refresh, invalid, retryAt: Date.now() + (invalid ? 300000 : 60000) };
          if (invalid) clearTimeout(this.refreshTimer);
          else this.scheduleRefresh(60000);
        }
        throw error;
      }).finally(() => {
        if (this.refreshing === pending) this.refreshing = null;
      });
    }
    const session = await this.refreshing.promise;
    if (session.refresh !== await this.credential()) throw Error('阿里云盘账号已更改，请重试');
    return session;
  }

  scheduleRefresh(ms) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.account().catch(() => {}), Math.ceil(ms));
    this.refreshTimer.unref();
  }

  async login(refresh, activeQr) {
    const data = await post('/v2/account/token', { grant_type: 'refresh_token', refresh_token: refresh });
    const drive_id = data.resource_drive_id || data.default_drive_id;
    if (!data.access_token || !drive_id) throw Error('请重新登录阿里云盘');
    const previous = await this.credential();
    if (activeQr ? !activeQr() : previous !== refresh) throw Error('阿里云盘账号已更改，请重试');
    // 只有验证成功后才替换原账号，持久化服务端轮换后的 Refresh Token。
    const next = data.refresh_token || refresh;
    if (next !== previous) await this.credentials.setCredential(this.id, 'refreshtoken', next);
    if (activeQr) this.refreshing = null;
    this.failed = null;
    const ttl = Math.max(1, Number(data.expires_in) || 3600) * 1000;
    const interval = Math.min(2147483647, ttl - Math.min(120000, ttl / 5));
    this.session = {
      refresh: next, drive_id, headers: { Authorization: 'Bearer ' + data.access_token },
      until: Date.now() + interval
    };
    this.scheduleRefresh(interval);
    return this.session;
  }

  async playAccount(account, shareId, fileId, token, share, mode) {
    const key = JSON.stringify([account.drive_id, shareId, fileId]);
    if (!this.pending.has(key)) {
      this.pending.set(key, saveVideo(shareId, fileId, token, share, account).finally(() => this.pending.delete(key)));
    }
    const ids = { drive_id: account.drive_id, file_id: await this.pending.get(key) };
    if (mode === 'speed') return streamVideo(ids, account.headers, false);
    const original = await post('/v2/file/get_download_url', { ...ids, expire_sec: 14400 }, account.headers);
    return media(original.url || original.download_url, '');
  }

  async resolvePlay({ shareId, fileId, playToken: token, mode }) {
    if (!['preview', 'original', 'speed'].includes(mode) ||
        ![shareId, fileId, token?.parent].every(id => typeof id === 'string' && idPattern.test(id))) {
      throw Error('阿里云盘选集无效，请重新打开分享');
    }
    const share = await shareHeaders(shareId, token.pwd || '');
    if (mode === 'preview') {
      return streamVideo({ share_id: shareId, file_id: fileId, drive_id: token.drive }, share, true);
    }
    const account = await this.account();
    try {
      return await this.playAccount(account, shareId, fileId, token, share, mode);
    } catch (error) {
      if (error.code !== 'ALI_AUTH' || this.session !== account) throw error;
      account.until = 0;
      return this.playAccount(await this.account(), shareId, fileId, token, share, mode);
    }
  }
}

module.exports = { AliPan, sharePattern, parseShare, withPassword };
