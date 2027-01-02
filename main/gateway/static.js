const fs = require('fs');
const path = require('path');
const RENDERER_DIR = path.join(__dirname, '..', '..', 'renderer');

// ===================== 静态文件 =====================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
};

/** 路径必须真正落在 renderer 目录内（startsWith 会放过 rendererX 这类同前缀兄弟目录） */
function insideRenderer(p) {
  const rel = path.relative(RENDERER_DIR, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 静态文件直出。js/css/html 用 no-cache（版本升级后立即可见）但补上 ETag 协商：
 * 内容未变时新窗口只走一次 ~200B 的 304 往返，不再整包重拉——此前每个播放器
 * 新窗口都要从本地服务全量重下 hls.min.js(624KB)+player.js 模块图+CSS（~770KB），
 * 服务事件循环正忙（站点加载/推流）时这就是「点卡片后播放器半天弹不出内容」的主因
 */
function serveStatic(req, res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('File not found');
    }
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const ext = path.extname(filePath).toLowerCase();
    const cacheCtl = ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'Cache-Control': cacheCtl, ETag: etag });
      return res.end();
    }
    fs.readFile(filePath, (err2, content) => {
      if (err2) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('File not found');
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': cacheCtl,
        ETag: etag
      });
      res.end(content);
    });
  });
}

const pages = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'], ['/player', 'player.html'], ['/player.html', 'player.html'],
  ['/website', 'settings.html'], ['/website/', 'settings.html'], ['/website/index.html', 'settings.html'],
  ['/settings', 'settings.html'], ['/settings.html', 'settings.html'], ['/favicon.ico', 'assets/favicon.ico']
]);
function serveRenderer(req, res, pathname) {
  const page = pages.get(pathname);
  if (page) return serveStatic(req, res, path.join(RENDERER_DIR, page));
  if (pathname.endsWith('.html') || /^\/(?:assets|css|js)\//.test(pathname)) {
    const file = path.join(RENDERER_DIR, path.normalize(pathname));
    if (insideRenderer(file)) return serveStatic(req, res, file);
  }
  // 只有页面导航回退到首页。已移除的接口不能返回 200 和一整页 HTML。
  if (req.method === 'GET' && !pathname.includes('.') && req.headers.accept?.includes('text/html')) {
    return serveStatic(req, res, path.join(RENDERER_DIR, 'index.html'));
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

module.exports = { serveRenderer };
