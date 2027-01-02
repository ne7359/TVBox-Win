'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const transport = require('../lib/transport');
const { handleApp } = require('./protocol');

// 只调用本机引擎的两个配置接口。错误信息不带配置正文或后端返回值。
function engineDB(value) {
  const write = value !== undefined;
  const url = transport.ENGINE + '/website/api/db' + (write ? '' : '/json');
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error(write ? '引擎配置写入失败' : '未能读取原有引擎配置'));
    const req = transport.request(url, {
      method: write ? 'POST' : 'GET',
      headers: write ? { 'content-type': 'application/json' } : {},
      signal: AbortSignal.timeout(60000)
    }, res => {
      const chunks = [];
      res.on('error', fail);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200 || result.code !== 0) return fail();
          resolve(result.data);
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(write ? JSON.stringify(value) : undefined);
  });
}

async function saveBackup(root, data, kind) {
  const folder = path.join(root, 'userdata', 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = (kind === 'config' ? 'wexfnwconfig' : 'TVBoxWin') + '-' + stamp + '-' + randomUUID().slice(0, 8) + '.json';
  const file = path.join(folder, name);
  try {
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(file + '.tmp', JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(file + '.tmp', file);
    return path.join('userdata', 'backups', name);
  } catch {
    throw Error('无法创建本地备份，已停止导入。请检查目录权限和磁盘空间');
  }
}

async function restore({ root, profile, engine = engineDB, onProfileImported }, kind, text) {
  const { parseBackup, engineSnapshot, MAX_ENGINE } = await import('../renderer/js/settings/backup-format.js');
  const pack = parseBackup(kind, text);
  for (const source of pack.profile?.tvbox_user_sources || []) {
    if (source.localConfig && require('./source-import').localId(JSON.stringify(source.localConfig)) !== source.url) {
      throw Error('本地源内容与地址不一致，请检查迁移备份');
    }
  }
  const local = pack.profile && profile.prepareImport(pack.profile, pack.absentProfileKeys);
  let original;
  if (pack.engine) {
    if (Buffer.byteLength(JSON.stringify(pack.engine)) > MAX_ENGINE) throw Error('配置库超出引擎的 20 MB 限制');
    original = await engine();
    if (!original || typeof original !== 'object' || Array.isArray(original) ||
        Buffer.byteLength(JSON.stringify(original)) > MAX_ENGINE) {
      throw Error('未能获取可恢复的原配置，已取消导入');
    }
  }
  const snapshot = local ? {
    type: 'tvbox-win', version: 1, at: Date.now(), profile: local.before,
    ...(local.missing.length ? { absentProfileKeys: local.missing } : {}),
    engine: engineSnapshot(original)
  } : engineSnapshot(original);
  const backup = await saveBackup(root, snapshot, kind);
  try {
    if (pack.engine) await engine(pack.engine);
    local?.commit();
    onProfileImported?.();
    return { backup };
  } catch (error) {
    // 引擎可能已替换内存中的配置才返回失败，超时也要尝试恢复。
    let incomplete = error.rollbackFailed;
    if (pack.engine) {
      try { await engine(original); }
      catch { incomplete = true; }
    }
    const status = incomplete ? '无法确认已完整恢复，请检查并从备份恢复' : '已保留原数据';
    throw Error(error.message + '。' + status + '。备份位于 ' + backup);
  }
}

function initBackupImport({ ipcMain, ...options }) {
  let busy = false;
  handleApp(ipcMain, 'app:import-backup', async (e, kind, text) => {
    if (!['/settings', '/settings.html', '/website', '/website/', '/website/index.html'].includes(new URL(e.senderFrame.url).pathname)) {
      throw Error('请在设置中心导入备份');
    }
    if (busy) return { error: '正在导入，请稍后重试' };
    busy = true;
    try { return await restore(options, kind, text); }
    catch (error) { return { error: error.message }; }
    finally { busy = false; }
  });
}
module.exports = { initBackupImport };
