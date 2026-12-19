'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 服务缓存只保存可重建数据；失败不影响主流程。
function readJson(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

module.exports = { readJson, writeJsonAtomic };
