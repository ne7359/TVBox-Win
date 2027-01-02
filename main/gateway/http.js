// 网关媒体与预取接口共用的输入及响应处理。
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

function validUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:' ? String(value) : '';
  } catch { return ''; }
}

function readJsonBody(req, res, cb) {
  const parts = [];
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size <= 65536) parts.push(chunk);
  });
  req.on('error', () => { if (!res.writableEnded) res.destroy(); });
  req.on('end', () => {
    if (size > 65536) return json(res, 413, { error: '请求体超过 64 KiB' });
    let data;
    try { data = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch {}
    if (!data || typeof data !== 'object' || Array.isArray(data)) return json(res, 400, { error: '无效的 JSON 请求' });
    cb(data);
  });
}

/** 本机请求判定：Origin 缺省（同源/Electron file://）或指向回环地址。
    用于保护代理抓取与后端管理接口，防止用户浏览器里的任意网页借网关探测外网/内网。 */
function isLocalRequest(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'tvbox://app') return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch (e) { return false; }
}

const ownerOf = params => (params.get('owner') || 'legacy').slice(0, 80);
module.exports = { json, readJsonBody, validUrl, isLocalRequest, ownerOf };
