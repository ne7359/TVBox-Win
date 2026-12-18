'use strict';
// 第三方引擎升级后手工重放。只移除启动时的每日任务，保留用户发起的播放与转存。
const fs = require('node:fs');
const path = require('node:path');
const entry = path.resolve(__dirname, '../backend/index.js');
const launch = 's.dailyTransfer.prepare(),';
const marker = '/* TVBox Win: daily transfer disabled */';
const anchor = 's.get("/health",';

function patchEngine(source) {
  const original = launch + anchor;
  const patched = marker + anchor;
  const count = token => source.split(token).length - 1;
  if (count(patched) === 1 && !source.includes('.dailyTransfer.prepare(')) return source;
  if (count(original) !== 1 || count('.dailyTransfer.prepare(') !== 1 || source.includes(marker)) {
    throw Error('引擎启动逻辑已变化，请核对每日任务入口并更新补丁和回归测试');
  }
  return source.replace(original, patched);
}

if (require.main === module) {
  const source = fs.readFileSync(entry, 'utf8');
  const result = patchEngine(source);
  if (result !== source) {
    if (process.argv.includes('--check')) throw Error('引擎未应用每日转存补丁，请执行 npm run patch:engine 后复测');
    fs.writeFileSync(entry, result);
  }
  console.log('引擎启动检查通过，已禁用每日转存');
}
module.exports = { patchEngine };
