'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { httpProbe } = require('./http');
const { readJson, writeJsonAtomic } = require('../service-store');

const OK_TTL = 30 * 60e3;
const FAIL_TTL = 5 * 60e3;
const DEFAULT_TIMEOUT = 6000;
const MAX_BYTES = 4096;
const MAX_CONCURRENCY = 8;
const MAX_URLS = 60;
const ENTRY_MAX_AGE = 7 * 86400e3;
const ENTRY_LIMIT = 1000;

let healthFile = '';
let healthMap = null;
let generation = 0;
const inflight = new Map();

function isHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

function headerSignature(headers) {
  const entries = Object.entries(headers || {})
    .filter(([k, v]) => k && typeof v === 'string')
    .map(([k, v]) => [k.toLowerCase(), v.trim()])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return entries;
}

function healthKey(url, headers) {
  return crypto.createHash('sha256')
    .update(String(url || '') + '\n' + JSON.stringify(headerSignature(headers)))
    .digest('hex');
}

function configure(options = {}) {
  const next = options.dataRoot ? path.join(options.dataRoot, 'service-cache', 'live-health.json') : '';
  if (next !== healthFile) {
    healthFile = next;
    healthMap = null;
    generation++;
    inflight.clear();
  }
  return healthFile;
}

function isConfigured() {
  return !!healthFile;
}

function ensureLoaded() {
  if (healthMap) return healthMap;
  const raw = healthFile ? readJson(healthFile, {}) : {};
  const now = Date.now();
  healthMap = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== 'object' || !/^[0-9a-f]{64}$/.test(key)) continue;
      if (!Number.isFinite(value.at) || now - value.at > ENTRY_MAX_AGE) continue;
      healthMap[key] = {
        ok: !!value.ok,
        ms: Math.max(0, Number(value.ms) || 0),
        at: Number(value.at),
        ...(Number.isFinite(value.height) ? { height: Number(value.height) } : {}),
        ...(Number.isFinite(value.bandwidth) ? { bandwidth: Number(value.bandwidth) } : {}),
        ...(typeof value.error === 'string' && value.error ? { error: value.error.slice(0, 300) } : {})
      };
    }
  }
  return healthMap;
}

function persist() {
  if (!healthFile || !healthMap) return;
  const now = Date.now();
  const entries = Object.entries(healthMap)
    .filter(([, value]) => value && now - value.at <= ENTRY_MAX_AGE)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, ENTRY_LIMIT);
  const keep = new Set(entries.map(([key]) => key));
  for (const key of Object.keys(healthMap)) {
    if (!keep.has(key)) delete healthMap[key];
  }
  writeJsonAtomic(healthFile, healthMap);
}

function isFresh(value, now = Date.now()) {
  if (!value?.at) return false;
  return now - value.at < (value.ok ? OK_TTL : FAIL_TTL);
}

function contentType(headers) {
  const raw = headers?.['content-type'];
  return String(Array.isArray(raw) ? raw[0] : raw || '').toLowerCase();
}

function parsePlaylistHealth(text, startedAt) {
  if (!/#EXTM3U/i.test(text)) return null;
  const bandwidths = [...text.matchAll(/BANDWIDTH=(\d+)/gi)].map(m => Number(m[1])).filter(Number.isFinite);
  const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map(m => Number(m[1])).filter(Number.isFinite);
  return {
    ok: true,
    ms: Date.now() - startedAt,
    at: Date.now(),
    ...(heights.length ? { height: Math.max(...heights) } : {}),
    ...(bandwidths.length ? { bandwidth: Math.max(...bandwidths) } : {})
  };
}

async function probeOne(entry, timeout) {
  const startedAt = Date.now();
  try {
    const response = await httpProbe(entry.url, {
      timeout,
      maxBytes: MAX_BYTES,
      maxRedirects: 4,
      headers: entry.headers || {}
    });
    const ms = Date.now() - startedAt;
    if (response.statusCode < 200 || response.statusCode >= 400) {
      return { ok: false, ms, at: Date.now(), error: `HTTP ${response.statusCode}` };
    }

    const text = response.truncated
      ? response.body.toString('utf8', 0, Math.min(response.body.length, MAX_BYTES))
      : response.body.toString('utf8');
    if (text) {
      const playlist = parsePlaylistHealth(text, startedAt);
      if (playlist) return playlist;
    }

    const type = contentType(response.headers);
    if (/^(?:video|audio)\//i.test(type) || /mpegurl/i.test(type) || /application\/octet-stream/i.test(type)) {
      return { ok: true, ms, at: Date.now() };
    }
    return { ok: false, ms, at: Date.now(), error: type ? `不是可播放的直播流（${type.split(';')[0]}）` : '不是可播放的直播流' };
  } catch (error) {
    const name = String(error?.message || error || '网络错误');
    return { ok: false, ms: Date.now() - startedAt, at: Date.now(), error: name.slice(0, 300) };
  }
}

async function pool(items, limit, run) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await run(items[index], index);
    }
  }));
  return results;
}

function normalizeEntries(entries) {
  const out = [];
  const seen = new Set();
  for (const raw of entries || []) {
    const item = typeof raw === 'string' ? { url: raw } : (raw || {});
    const url = String(item.url || '').trim();
    if (!url || !isHttpUrl(url)) continue;
    const headers = item.headers && typeof item.headers === 'object' ? item.headers : {};
    const key = healthKey(url, headers);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      url,
      headers,
      source: String(item.source || ''),
      raw: item
    });
  }
  return out;
}

async function probe(entries, options = {}) {
  const map = ensureLoaded();
  const normalized = normalizeEntries(entries);
  if (!normalized.length) return map;
  const probeGeneration = generation;

  const now = Date.now();
  const force = options.force === true;
  const timeout = Math.max(1000, Math.min(Number(options.timeout) || DEFAULT_TIMEOUT, 15000));
  const limit = Math.max(1, Math.min(Number(options.maxUrls) || MAX_URLS, MAX_URLS));
  const todo = normalized.filter(entry => force || !isFresh(map[entry.key], now)).slice(0, limit);
  if (!todo.length) return map;

  const updates = [];
  await pool(todo, MAX_CONCURRENCY, async (entry) => {
    let pending = inflight.get(entry.key);
    if (!pending) {
      pending = probeOne(entry, timeout)
        .then((value) => ({ key: entry.key, value }))
        .finally(() => { if (inflight.get(entry.key) === pending) inflight.delete(entry.key); });
      inflight.set(entry.key, pending);
    }
    const { key, value } = await pending;
    updates.push({ key, value });
  });
  if (probeGeneration !== generation) return ensureLoaded();
  const current = ensureLoaded();
  for (const { key, value } of updates) current[key] = value;
  persist();
  return map;
}

function healthFor(url, headers) {
  return ensureLoaded()[healthKey(url, headers)] || null;
}

function rankEntries(entries) {
  const map = ensureLoaded();
  const now = Date.now();
  const list = (entries || []).map((entry, index) => ({
    entry,
    index,
    health: isFresh(map[healthKey(entry.url, entry.headers)], now)
      ? map[healthKey(entry.url, entry.headers)]
      : null
  }));
  const bucket = (health) => health ? (health.ok ? 0 : 2) : 1;
  return list.sort((a, b) => {
    const ba = bucket(a.health), bb = bucket(b.health);
    if (ba !== bb) return ba - bb;
    if (ba === 0) {
      const height = (b.health.height || 0) - (a.health.height || 0);
      if (height) return height;
      const bandwidth = (b.health.bandwidth || 0) - (a.health.bandwidth || 0);
      if (bandwidth) return bandwidth;
      const ms = (a.health.ms || 0) - (b.health.ms || 0);
      if (ms) return ms;
    }
    return a.index - b.index;
  }).map(item => item.entry);
}

function snapshot() {
  return { ...ensureLoaded() };
}

function clear() {
  const current = ensureLoaded();
  for (const key of Object.keys(current)) delete current[key];
  generation++;
  inflight.clear();
  if (healthFile) writeJsonAtomic(healthFile, {});
  return {};
}

module.exports = {
  OK_TTL,
  FAIL_TTL,
  MAX_BYTES,
  MAX_CONCURRENCY,
  MAX_URLS,
  configure,
  isConfigured,
  healthKey,
  isFresh,
  probe,
  probeOne,
  healthFor,
  rankEntries,
  snapshot,
  clear
};
