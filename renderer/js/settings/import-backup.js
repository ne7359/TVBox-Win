import { broadcast } from '../store.js';
import { toast } from '../ui.js';
import { parseBackup, emptyEngine } from './backup-format.js';

export async function importBackup(kind, input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return false;
  try {
    const text = await file.text();
    const pack = parseBackup(kind, text);
    const target = kind === 'config' ? '整份配置库（含账号）' :
      '备份涉及的用户数据' + (pack.engine ? '和整份配置库（含账号）' : '');
    const warning = emptyEngine(pack.engine) ? '这是空库备份，将清空当前配置库和账号。' : '';
    if (!confirm(warning + '导入将覆盖' + target + '。覆盖前会在数据目录的 userdata/backups 中保存明文备份，请妥善保管。确定继续？')) return false;
    if (!window.tvboxNative?.importBackup) throw Error('请在 TVBox Win 设置中心导入');
    const result = await window.tvboxNative.importBackup(kind, text);
    if (result.error) throw Error(result.error);
    if (pack.engine) broadcast('builtin-sites-changed', {});
    broadcast('config-changed', {});
    toast('导入完成，原数据已备份到 ' + result.backup, 'warn', 6500);
    return true;
  } catch (err) {
    toast('导入失败：' + err.message, 'err', 9000);
    return false;
  }
}
