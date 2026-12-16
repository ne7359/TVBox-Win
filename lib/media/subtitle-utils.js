'use strict';
const http = require('http');
const https = require('https');

// ---- minimal range GET (raw http module; keepalives not needed) ----
function fetchRange(url, headers, start, end, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = require('../transport').get(url, {
      headers: { ...headers, Range: `bytes=${start}-${end}` },
      signal, timeout: timeoutMs || 30000,
    }, (res) => {
      if (res.statusCode >= 300) { res.resume(); return done(reject, new Error('upstream HTTP ' + res.statusCode)); }
      const chunks = [];
      let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > 64 * 1024 * 1024) {
          res.destroy(new Error('字幕分段超出读取上限'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, { buf: Buffer.concat(chunks), status: res.statusCode, headers: res.headers }));
      res.on('error', (e) => done(reject, e));
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', (e) => done(reject, e));
  });
}

// MKV 导出 SRT/ASS，MP4 导出 VTT。统一时间分解，保留各格式的小数精度。
function formatTime(value, format) {
  const ms = Math.max(0, Math.round(value));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const hours = Math.floor(ms / 3600000);
  const stamp = [format === 'vtt' ? pad(hours) : hours, pad(Math.floor(ms / 60000) % 60), pad(Math.floor(ms / 1000) % 60)].join(':');
  if (format === 'ass') return stamp + '.' + pad(Math.floor(ms % 1000 / 10));
  return stamp + (format === 'srt' ? ',' : '.') + pad(ms % 1000, 3);
}

// Matroska 的 ASS 帧以 ReadOrder、Layer 和六个样式字段开头，正文中也可能含逗号。
function assBody(text, plain = false) {
  const body = text.replace(/^\d+,-?\d+,(?:[^,\r\n]*,){6}/, '');
  return plain ? body.replace(/\{\\[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ') : body;
}
module.exports = { fetchRange, formatTime, assBody };
