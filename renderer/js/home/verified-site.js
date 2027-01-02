import { safeFetchJson } from '../spider.js';
import { alternateSites, endpointKey } from './alternate.js';
import { probeSite } from './site-request.js';

// 站点缓存只决定检查顺序。验证和切换都使用网关实际分配的站点 key，不能用原始配置的重复 key。
export async function findVerifiedSite(current, sources, active, {
  signal, cached, progress, report, cooling, probe = probeSite, fetchJson = safeFetchJson
}) {
  const checked = new Set();
  const queue = sources.filter(s => s.url && s.url !== active.sourceUrl &&
    !/^(builtin|drpy-corpus):/.test(s.url) && !s.url.endsWith('.js.md5'))
    .map(src => ({ src, known: !!alternateSites(current, cached?.(src.url)?.sites).length }))
    .sort((a, b) => Number(b.known) - Number(a.known));
  let failed = 0, unavailable = 0;
  const stop = new AbortController();
  const pending = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  async function inspect(src, config) {
    pending.throwIfAborted();
    let data;
    try {
      data = config ? { config } : await fetchJson('/api/ext/config?sitesOnly=1&url=' + encodeURIComponent(src.url),
        null, 10000, pending);
      if (!Array.isArray(data?.config?.sites)) throw Error('订阅不可用');
    } catch {
      pending.throwIfAborted();
      unavailable++;
      return;
    }
    const candidates = alternateSites(current, data.config.sites);
    for (const site of candidates) {
      const id = endpointKey(site);
      if (checked.has(id) || site._extSrc !== src.url) continue;
      if (cooling?.(site, src.url)) { failed++; continue; }
      checked.add(id);
      const started = performance.now();
      progress?.(site);
      try {
        const page = await probe(site, src.url, { signal: pending });
        pending.throwIfAborted();
        if (!page?.list?.length) throw Object.assign(Error('暂无内容'), {code:'EMPTY_LIST'});
        report?.(site, src.url, true, performance.now() - started);
        return { site, url: src.url, page, data };
      } catch (e) {
        pending.throwIfAborted();
        failed++;
        const empty = e.code === 'EMPTY_LIST';
        report?.(site, src.url, empty ? null : false, performance.now() - started, empty ? 'empty' : 'failed');
      }
    }
  }
  // 优先本订阅；跨订阅最多两路并行，一个无响应的订阅不阻塞其他候选。
  const local = await inspect({ url:active.sourceUrl }, active);
  if (local) return local;
  let found;
  async function worker() {
    while (queue.length && !found) {
      try {
        const result = await inspect(queue.shift().src);
        if (!result || found) continue;
        found = result;
        stop.abort();
      } catch (e) {
        if (!found) throw e;
      }
    }
  }
  await Promise.all([worker(), worker()]);
  signal?.throwIfAborted();
  return found || { failed, unavailable };
}
