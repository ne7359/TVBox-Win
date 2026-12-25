'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { handleApp } = require('./protocol');
const {
  fetchConfigDocument, parseConfigBuffer, remoteConfigUrl, subscriptionEntries
} = require('../lib/sources/config');
const { buildPanSourceConfig } = require('../lib/sources/pansearch');

const MAX_FILE = 8 * 1024 * 1024;
const MAX_BATCH = 16 * 1024 * 1024;
const MAX_DOCUMENTS = 64;
const MAX_ENTRIES = 512;

// 本地源随 tvbox_user_sources 保存和迁移。预览取消不写磁盘，网关只接收
// 内容 ID，不能根据渲染进程传来的路径去读取用户文件。
function localId(json) {
  return 'tvbox-local://' + createHash('sha256').update(json).digest('hex');
}

function createPanSource(draft) {
  const { name, config } = buildPanSourceConfig(draft);
  const raw = JSON.stringify(config);
  return { name, url: localId(raw), localConfig: config };
}

function readLocalConfig(profile, url) {
  const rows = profile?.({ op: 'get', key: 'tvbox_user_sources' }).value;
  const config = rows?.find(row => row.url === url)?.localConfig;
  if (!config) throw Error('未找到本地源，请重新导入 JSON 文件');
  const json = JSON.stringify(config);
  if (localId(json) !== url) throw Error('本地源内容已损坏，请重新导入 JSON 文件');
  // buildState 会修改站点键并写入引擎信息，不得污染主进程的偏好缓存。
  return JSON.parse(json);
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function childTarget(value, doc) {
  if (doc.base || /^https?:\/\//i.test(value)) return { url: remoteConfigUrl(value, doc.base) };
  // 只允许相对于用户所选清单的 .json，不接受 file:、盘符或网络路径。
  let rel = value;
  try { rel = decodeURIComponent(value); } catch { /* 文件名可包含 % */ }
  rel = rel.replace(/\\/g, '/');
  if (!rel || rel.includes(':') || path.isAbsolute(rel) || !/\.json$/i.test(rel)) {
    throw Error('需要 HTTP(S) 地址或相对的 .json 文件名');
  }
  const file = path.resolve(path.dirname(doc.file), rel);
  if (!inside(doc.root, file)) throw Error('子配置超出所选文件的目录');
  return { file, root: doc.root };
}

async function readFile(target, budget) {
  const file = await fs.realpath(target.file);
  const root = target.root || path.dirname(file);
  if (!inside(root, file)) throw Error('子配置超出所选文件的目录');
  if (!/\.json$/i.test(file)) throw Error('请选择 .json 文件');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_FILE) throw Error('请选择不超过 8 MB 的 JSON 文件');
  if (stat.size > budget.remaining) throw Error('本批本地文件已超出 16 MB，请减少所选文件');
  budget.remaining -= stat.size;
  return { file, root, ...parseConfigBuffer(await fs.readFile(file), 'application/json') };
}

function fallbackName(target) {
  if (target.file) return path.basename(target.file).replace(/\.json$/i, '');
  const u = new URL(target.url);
  const name = u.pathname.split('/').pop().replace(/\.json$/i, '');
  try { return decodeURIComponent(name) || u.hostname; } catch { return name || u.hostname; }
}

async function previewSources({ url, filePaths }) {
  const signal = AbortSignal.timeout(45000);
  const visited = new Set(), warnings = [];
  const budget = { remaining: MAX_BATCH };
  let count = 0, duplicates = 0;
  async function visit(target, label = '', depth = 0) {
    const name = label || fallbackName(target);
    const id = target.url || path.resolve(target.file);
    if (visited.has(id)) { duplicates++; return []; }
    if (depth > 4) throw Error('多仓嵌套超过 4 层');
    if (visited.size >= MAX_DOCUMENTS) throw Error('一次最多解析 64 份清单或本地文件');
    visited.add(id);
    const doc = target.url ? await fetchConfigDocument(target.url, signal) : await readFile(target, budget);
    if (doc.base) visited.add(remoteConfigUrl(doc.base));
    // readFile 返回 realpath 展开后的真实路径。所选文件路径可能含符号链接或
    // Windows 短文件名（如临时目录的 RUNNER~1），与子清单回指时按真实目录
    // 拼出的路径字符串不同；把真实路径也登记，循环引用才能被识别，
    // 否则根清单会被当作新清单重复展开，源名前缀串层。
    if (doc.file) visited.add(doc.file);
    const children = [];
    for (const entry of subscriptionEntries(doc.config)) {
      if (++count > MAX_ENTRIES) {
        warnings.push('一次最多预览 512 个条目，后续条目已跳过');
        break;
      }
      try {
        const child = childTarget(entry.url, doc);
        const title = [label, entry.group, entry.name || fallbackName(child)].filter(Boolean).join(' / ');
        children.push({ target: child, name: title, load: !child.url || entry.warehouse });
      } catch (e) {
        warnings.push((entry.name || name) + '：' + e.message);
      }
    }
    if (children.length) return expand(children, depth + 1);

    const list = value => Array.isArray(value) ? value : [];
    const sites = list(doc.config.sites).filter(s => s && (s.api || s.key || s.name));
    const lives = list(doc.config.lives).filter(s => s?.url);
    if (!sites.length && !lives.length) throw Error('未找到可导入的站点、直播或多仓列表');
    if (target.url) return [{ name, url: target.url }];

    const localConfig = { sites, lives, parses: list(doc.config.parses) };
    return [{ name, url: localId(JSON.stringify(localConfig)), localConfig }];
  }

  // store 需要读取下一层清单。urls 的在线源在实际切换时再加载。
  async function expand(items, depth) {
    const rows = [];
    for (let i = 0; i < items.length; i += 4) {
      const results = await Promise.all(items.slice(i, i + 4).map(async ({ target, name, load }) => {
        if (!load) return visited.has(target.url) ? [] : [{ name, url: target.url }];
        try { return await visit(target, name, depth); }
        catch (err) {
          warnings.push((name || fallbackName(target)) + '：' +
            (err.code === 'ENOENT' ? '未找到文件' : err.name === 'TimeoutError' ? '读取超时' : err.message));
          return [];
        }
      }));
      for (const batch of results) rows.push(...batch);
    }
    return rows;
  }

  const items = filePaths
    ? filePaths.map(file => ({ target: { file }, load: true }))
    : [{ target: { url: remoteConfigUrl(url) }, load: true }];
  const rows = await expand(items, 0);
  const unique = new Map();
  for (const row of rows) if (!unique.has(row.url)) unique.set(row.url, row);
  if (!unique.size) throw Error(warnings[0] || '未找到可导入的源，请检查清单是否循环引用');
  duplicates += rows.length - unique.size;
  if (duplicates) warnings.push('已跳过 ' + duplicates + ' 个重复或循环引用的条目');
  return { sources: [...unique.values()], warnings };
}

async function pickJson(event) {
  const { BrowserWindow, dialog } = require('electron');
  return dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: '导入 TVBox 源或多仓', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'TVBox 配置', extensions: ['json'] }]
  });
}

function initSourceImport({ ipcMain, choose = pickJson }) {
  handleApp(ipcMain, 'app:import-sources', async (event, url) => {
    try {
      if (url != null) return await previewSources({ url });
      const result = await choose(event);
      if (result.canceled || !result.filePaths?.length) return null;
      return await previewSources({ filePaths: result.filePaths });
    } catch (err) { return { error: err.message }; }
  });
  handleApp(ipcMain, 'app:create-pan-source', async (_event, draft) => {
    try { return createPanSource(draft); }
    catch (err) { return { error: err.message }; }
  });
}

module.exports = { initSourceImport, previewSources, readLocalConfig, localId, createPanSource };
