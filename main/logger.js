'use strict';

const fs = require('fs');
const path = require('path');
const { redact } = require('./diagnostics');

const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 });
const LABELS = Object.freeze({ error: 'ERROR', warn: 'WARN', info: 'INFO', debug: 'DEBUG' });
const FILES = Object.freeze({
  main: 'main.log',
  backend: 'backend.log',
  play: 'play-debug.log',
  stream: 'stream-debug.log'
});
const LIMITS = Object.freeze({
  main: 1024 * 1024,
  backend: 5 * 1024 * 1024,
  play: 1024 * 1024,
  stream: 1024 * 1024
});

const state = { enabled: true, level: 'info', root: '' };

function normalizeLevel(value, fallback = 'info') {
  const level = String(value || '').toLowerCase();
  return Object.hasOwn(LEVELS, level) ? level : fallback;
}

function normalizeConfig(source = {}) {
  return {
    enabled: source.logEnabled !== false,
    level: normalizeLevel(source.logLevel, 'info')
  };
}

function configure(source = {}) {
  const next = normalizeConfig(source && typeof source === 'object' ? source : {});
  state.enabled = next.enabled;
  state.level = next.level;
  return getConfig();
}

function setRoot(root) {
  state.root = root ? path.resolve(root) : '';
}

function getConfig() {
  return { enabled: state.enabled, level: state.level, root: state.root };
}

function allows(level = 'info') {
  const normalized = normalizeLevel(level);
  return state.enabled && LEVELS[normalized] <= LEVELS[state.level];
}

function rotate(file, limit) {
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  if (stat.size < limit) return;
  const backup = file + '.1';
  try { fs.unlinkSync(backup); } catch {}
  fs.renameSync(file, backup);
}

function append(channel, line, rootOverride) {
  if (!state.enabled) return false;
  const root = rootOverride ? path.resolve(rootOverride) : state.root;
  if (!root) return false;
  const file = path.join(root, 'logs', FILES[channel]);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotate(file, LIMITS[channel]);
    fs.appendFileSync(file, line.endsWith('\n') ? line : line + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function safeComponent(value, fallback = 'Main') {
  const text = String(value || '').replace(/[^a-zA-Z0-9_.\-\u4e00-\u9fff]/g, '').slice(0, 32);
  return text || fallback;
}

function formatMain(level, message, component) {
  let text = String(message == null ? '' : message);
  let inferred = '';
  const tag = /^\[([A-Za-z0-9_.\-\u4e00-\u9fff]{1,32})\]\s*/.exec(text);
  if (tag) {
    inferred = tag[1];
    text = text.slice(tag[0].length);
  }
  const clean = redact(text).replace(/\r?\n/g, ' | ').slice(0, 2000);
  return `[${new Date().toISOString()}] [${LABELS[level]}] [${safeComponent(component || inferred)}] ${clean}`;
}

function writeMain(level, message, opts = {}) {
  const normalized = normalizeLevel(level);
  if (!allows(normalized)) return false;
  return append('main', formatMain(normalized, message, opts.component), opts.root);
}

function writeLine(channel, level, line, opts = {}) {
  const normalized = normalizeLevel(level);
  if (!allows(normalized) || !Object.hasOwn(FILES, channel)) return false;
  return append(channel, String(line == null ? '' : line), opts.root);
}

function inferLevel(value, fallback = 'info') {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric >= 50) return 'error';
    if (numeric >= 40) return 'warn';
    if (numeric >= 30) return 'info';
    return 'debug';
  }
  return normalizeLevel(value, fallback);
}

module.exports = {
  LEVELS,
  normalizeLevel,
  normalizeConfig,
  configure,
  setRoot,
  getConfig,
  allows,
  writeMain,
  writeLine,
  inferLevel
};
