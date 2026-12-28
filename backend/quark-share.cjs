'use strict';

const PAGE_SIZE = 100;
const MAX_REQUESTS = 400;
const CONCURRENCY = 4;
const order = new Intl.Collator('zh-CN', { numeric: true });
const seasonOrder = new Intl.Collator('zh-CN', { numeric: true, ignorePunctuation: true });
// 只信任当前客户端最近一次从夸克读取的分享信息，不从选集参数接收所有权标记。
const ownLists = new WeakMap();
function isOwnFile(client, file) {
  const list = ownLists.get(client);
  return !!list && list.shareId === file.shareId && list.stoken === file.stoken &&
    list.ids.has(String(file.fid));
}

// 同系列的季目录可能混用“ 第四季 (219集)”和“：第十季”。只转换排序键，保留原路径和文件名。
function seasonKey(path) {
  return path.replace(/第\s*([零〇一二两三四五六七八九十]+)\s*季/g, (_, text) => {
    const digits = text.replace(/〇/g, '零').replace(/两/g, '二')
      .replace(/[零一二三四五六七八九]/g, digit => '零一二三四五六七八九'.indexOf(digit));
    return '第' + digits.replace(/^(\d?)十(\d?)$/, (_, tens, ones) => (tens || '1') + (ones || '0')) + '季';
  });
}

function isFolder(row) {
  if (row.file === true) return false;
  return row.file === false || row.dir === true || row.file_type === 0 || row.file_type === '0';
}

// 复用引擎的登录、文件字段映射及媒体过滤。直接读完整响应，避免丢失 data 外的分页信息。
async function collectMediaFiles(client, shareId, stoken, { url, normalize, isMedia, join, log }) {
  const pending = [{ folderId: '0', path: '', depth: 0, page: 1 }];
  const folders = new Set(['0']);
  const files = new Map();
  const deadline = Date.now() + 40000;
  let requests = 0, own = false;

  async function load({ folderId, depth, page, total }) {
    log?.('share.detail.page.start', { page, depth });
    const reply = await client.get(url, {
      pwd_id: shareId, stoken, pdir_fid: folderId, force: 0, _page: page, _size: PAGE_SIZE,
      _fetch_banner: 1, _fetch_share: 1, _fetch_total: 1, _sort: 'file_type:asc,file_name:desc'
    }, { requireCookie: false });
    const list = reply?.data?.list;
    if (!Array.isArray(list)) throw Error('夸克分享详情解析失败');
    if (!depth && page === 1) own = [true, 1, '1'].includes(reply.data.share?.is_owner);
    // 后续页偶尔不再携带总数，不能用当页条数覆盖前一页已知的总数。
    const count = Number(reply.metadata?._total ?? reply.data.total);
    if (Number.isSafeInteger(count) && count > 0) total = Math.max(total || 0, count);
    log?.('share.detail.page.ok', { page, depth, listCount: list.length, total });
    return { list, total };
  }

  // 同一目录逐页读取，不同目录共用并发和请求预算。按入队顺序处理，结果不受返回顺序影响。
  while (pending.length) {
    if (requests + pending.length > MAX_REQUESTS) throw Error('夸克分享目录过大，请选择范围更小的分享');
    const batch = pending.splice(0, CONCURRENCY);
    requests += batch.length;
    const replies = await Promise.all(batch.map(load));
    if (Date.now() > deadline) throw Error('夸克分享目录读取超时，请稍后重试');
    for (const [i, job] of batch.entries()) {
      const { list, total } = replies[i];
      const { path, depth, page, seen = new Set() } = job;
      const before = seen.size;
      for (const row of list) {
        const fid = String(row?.fid ?? '');
        if (!fid) throw Error('夸克分享目录缺少文件标识');
        seen.add(fid);
        const entry = normalize(row, path);
        if (isFolder(row)) {
          if (folders.has(fid)) continue;
          folders.add(fid);
          pending.push({ folderId: fid, path: join(path, entry.name), depth: depth + 1, page: 1 });
        } else if (isMedia(entry) && !files.has(fid)) {
          // 转存时需要分享里的来源目录，与当前账号的临时目标目录无关。
          files.set(fid, { ...entry, parentId: String(row.pdir_fid || job.folderId) });
        }
      }
      if (list.length && seen.size === before) throw Error('夸克分享目录分页重复，请稍后重试');
      if (total ? seen.size < total : list.length >= PAGE_SIZE) {
        if (!list.length) throw Error('夸克分享目录分页不完整，请稍后重试');
        pending.push({ ...job, page: page + 1, seen, total });
      }
    }
  }
  if (own) ownLists.set(client, { shareId, stoken, ids: new Set(files.keys()) });
  else if (ownLists.get(client)?.shareId === shareId) ownLists.delete(client);
  const keys = new Map();
  for (const { path } of files.values()) if (!keys.has(path)) keys.set(path, seasonKey(path));
  return [...files.values()].sort((a, b) =>
    seasonOrder.compare(keys.get(a.path), keys.get(b.path)) || order.compare(a.path, b.path) || order.compare(a.name, b.name));
}

module.exports = { collectMediaFiles, isOwnFile };
