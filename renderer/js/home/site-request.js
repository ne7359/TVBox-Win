import { spiderCall } from '../spider.js';

export const temporaryFailure = message =>
  /超时|time[\s-]?out|network|ENOTFOUND|ECONN|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|fetch failed|failed to fetch|socket hang up|HTTP 5\d\d/i.test(message);

// init、首页和首分类共享等待上限。自动重试只重发失败的一步，不再重复整个初始化流程。
export async function firstPage(site, url, {signal, onRetry, timeout, request = spiderCall} = {}) {
  const slowRule = ['drpy', 'python'].includes(site._engine);
  const deadline = performance.now() + (timeout || (slowRule ? 35000 : 22000));
  const remaining = () => Math.ceil(deadline - performance.now());
  const call = async (action, body, limit) => {
    signal?.throwIfAborted();
    if (remaining() <= 0) throw Error('站点请求超时');
    try {
      const data = await request(site, action, body, url, Math.min(remaining(), limit), signal);
      signal?.throwIfAborted();
      if (data?.error) throw Error(data.error);
      return data;
    } catch (e) {
      signal?.throwIfAborted();
      if (e.name === 'AbortError') throw Error('站点请求超时');
      throw e;
    }
  };
  if (!['cms', 'appys', 'pansoo', 'pansearch', 'live'].includes(site._engine)) {
    // 旧脚本的 init 可能不存在，home 才是实际可用性的依据。
    try { await call('init', {}, slowRule ? 12000 : 6000); }
    catch { signal?.throwIfAborted(); }
  }
  let retried = false;
  async function fetchList(action, body) {
    try { return await call(action, body, slowRule ? 22000 : 12500); }
    catch (e) {
      if (!onRetry || retried || remaining() < 3000 || !temporaryFailure(e.message)) throw e;
      retried = true;
      onRetry(e);
      await new Promise(resolve => setTimeout(resolve, 500));
      return call(action, body, 6500);
    }
  }
  const home = await fetchList('home', {});
  const first = home.class?.[0];
  if (home.list?.length || !first) return { home, list: home.list || [] };
  try {
    const category = await fetchList('category', { tid: first.type_id, pg: 1, filter: true });
    return { home, category, list: category.list || [] };
  } catch (e) {
    // 让用户仍能切换到其他分类或只重试当前分类。
    e.home = home;
    throw e;
  }
}

// 备用站和手动体检都走真实请求，不读取界面上的旧推荐或触发播放。
export async function probeSite(site, url, options = {}) {
  if (site._ok === false) throw Error(site._reason || '当前站点暂不支持');
  if (site._engine === 'pansoo' || site._engine === 'pansearch') {
    throw Object.assign(Error('仅支持搜索'), { code: 'SEARCH_ONLY' });
  }
  const page = await firstPage(site, url, { timeout: 12000, ...options });
  if (page.home._gatewayStale || page.category?._gatewayStale) throw Error('站点只返回了缓存列表');
  if (!page.list.length) throw Object.assign(Error('暂无内容'), { code: 'EMPTY_LIST' });
  if (!page.list.some(x => x?.vod_id != null && String(x.vod_id).trim() && x.vod_name?.trim())) {
    throw Error('没有可打开的影片');
  }
  return page;
}
