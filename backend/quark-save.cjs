'use strict';

const { isOwnFile } = require('./quark-share.cjs');
const OWN_FILE = Symbol('own-file');

function ownShareRefusal(reply) {
  return Number(reply?.code) === 41017 &&
    /禁止转存自己的分享/.test(String(reply.message || reply.msg || ''));
}

// 只保留简短的中文业务提示，不透传链接、文件路径、标识符或响应正文。
function failure(reply, hint) {
  const code = Number(reply?.code);
  const suffix = Number.isSafeInteger(code) && code ? '（错误码 ' + code + '）' : '';
  const text = String(reply?.message || reply?.msg || '').trim();
  if (/^[\p{Script=Han}，。、！：\s]{2,60}$/u.test(text) && !/[\r\n]/.test(text) &&
      /文件|目录|分享|转存|权限|空间|限制|违规/.test(text) && !/密码|凭据|口令|密钥|令牌/.test(text)) {
    hint = text.replace(/[。！]+$/, '') + '。';
  }
  return Error('夸克转存失败' + suffix + '，' + hint);
}

async function findDirectory(client, config) {
  const { fileListUrl, saveDirName, maxPage, pageSize } = config;
  let total;
  for (let page = 1; page <= maxPage; page++) {
    const reply = await client.get(fileListUrl, {
      pdir_fid: 0, _page: page, _size: pageSize, _fetch_total: 1,
      _fetch_sub_dirs: 0, _sort: 'file_type:asc,updated_at:desc'
    });
    const rows = reply?.data?.list;
    if (!Array.isArray(rows) || Number(reply.code || 0) !== 0) {
      throw failure(reply, '无法读取夸克临时目录，请稍后重试。');
    }
    const dir = rows.find(row => row.file_name === saveDirName);
    if (dir) {
      if (dir.fid && dir.file !== true && (dir.file === false || dir.dir === true || dir.file_type === 0 || dir.file_type === '0')) {
        return dir.fid;
      }
      throw failure(null, '网盘根目录有同名文件，请检查 ' + saveDirName + ' 文件夹。');
    }
    const count = Number(reply.metadata?._total ?? reply.data.total);
    if (Number.isSafeInteger(count) && count >= 0) total = count;
    if (total != null ? page * pageSize >= total : rows.length < pageSize) return '';
    if (!rows.length) break;
  }
  throw failure(null, '未能完整读取网盘目录，请稍后重试。');
}

// 同时切集时合并目录查询和创建，迟到的失败不能清掉另一请求刚找到的新目录。
function ensureDirectory(client, config, log) {
  if (client.saveDirId) {
    log('save.dir.cache.hit');
    return client.saveDirId;
  }
  if (!client.pendingSaveDir) {
    client.pendingSaveDir = (async () => {
      log('save.dir.find.start');
      const id = await findDirectory(client, config);
      if (id) {
        log('save.dir.find.ok');
        return id;
      }
      log('save.dir.create.start');
      const created = await client.post(config.createDirUrl, {
        pdir_fid: '0', file_name: config.saveDirName, dir_path: '', dir_init_lock: false
      });
      if (!created?.data?.fid) throw failure(created, '无法创建夸克临时目录，请检查网盘后重试。');
      log('save.dir.create.ok');
      return created.data.fid;
    })().then(id => client.saveDirId = id).finally(() => { client.pendingSaveDir = null; });
  }
  return client.pendingSaveDir;
}

async function submitPlayback(client, file, log) {
  if (isOwnFile(client, file)) return OWN_FILE;
  const dir = await client.ensureSaveDir();
  log('save.dir.ready');
  let reply = await client.saveFile(file, dir);
  if (reply?.data?.task_id) return reply.data.task_id;
  // 旧选集或分享信息缺少 is_owner 时，夸克仍可能明确告知这是本人的分享。
  if (ownShareRefusal(reply)) return OWN_FILE;

  if (Number(reply?.code) === 41017) {
    // 41017 本身不能证明是分享失效。先查本账号下的转存目标，避免重扫整个分享。
    log('save.dir.recheck', { code: 41017 });
    if (client.saveDirId === dir) client.saveDirId = '';
    const current = await client.ensureSaveDir();
    if (current !== dir) {
      log('save.dir.changed');
      reply = await client.saveFile(file, current);
      if (Number(reply?.code) === 41017 && !reply?.data?.task_id && client.saveDirId === current) {
        client.saveDirId = '';
      }
    }
  } else if (/stoken|share_fid_token|分享凭证|分享令牌/i.test(reply?.message || reply?.msg || '')) {
    // 仅在分享凭证明确被拒时重取，且必须匹配原文件 ID。
    log('save.retry.fresh-stoken');
    const stoken = await client.fetchStoken(file.shareId, file.passcode || '');
    const files = await client.listMediaFiles(file.shareId, stoken);
    const match = files.find(f => String(f.fid) === String(file.fid));
    if (!match?.shareFidToken) throw failure(reply, '原文件已变更，请重新打开分享。');
    log('save.retry.token-recovered');
    reply = await client.saveFile({ ...file, stoken, shareFidToken: match.shareFidToken,
      parentId: match.parentId || file.parentId || '0' }, dir);
  }
  if (reply?.data?.task_id) return reply.data.task_id;
  if (ownShareRefusal(reply)) return OWN_FILE;
  throw failure(reply, '请在夸克中检查原文件和临时目录后重试。');
}

// 本人文件只交给当前账号的取流接口。清理路径只接受转存任务返回的、与原文件不同的 ID。
async function createPlayLinks(client, file, cacheKey, quality, log) {
  log('play.create.start');
  let temporaryId;
  try {
    const task = await submitPlayback(client, file, log);
    if (task === OWN_FILE) {
      log('play.own.start');
    } else {
      log('save.task.submitted');
      const saved = await client.querySaveFid(task);
      if (!saved || String(saved) === String(file.fid)) {
        throw failure(null, '未能确认临时副本，请检查网盘后重试。');
      }
      temporaryId = saved;
      log('save.task.done');
    }
    const { playUrl, downUrl } = await client.waitPlayLinksReady(temporaryId || file.fid);
    if (!playUrl && !downUrl) {
      if (task === OWN_FILE) throw Error('夸克未返回本人文件的播放地址，请在夸克中检查原文件。');
      throw Error('夸克播放地址为空');
    }
    const links = { playUrl: playUrl || downUrl, downUrl: downUrl || playUrl, headers: await client.playHeaders() };
    // 本人文件使用当前账号取流，不将带账号头的本人直链加入长期转存缓存。
    if (temporaryId) client.playCache.put(cacheKey, quality, links);
    log('play.create.ok');
    return links;
  } catch (err) {
    log('play.create.fail');
    throw err;
  } finally {
    if (temporaryId) {
      log('save.cleanup.start');
      await client.deleteQuietly(temporaryId);
      log('save.cleanup.done');
    }
  }
}

function checkTask(reply) {
  if (Number(reply?.data?.status) === 3) {
    throw failure(reply, '夸克未能完成转存，请检查原文件后重试。');
  }
}

module.exports = { ensureDirectory, submitPlayback, checkTask, createPlayLinks };
