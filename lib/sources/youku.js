'use strict';

// 优酷第一页的选项与影片来自同一份响应。只取标题和参数，不保存会话或链接。
function readYoukuFilters(url, body) {
  try {
    const page = new URL(url);
    if (page.origin !== 'https://www.youku.com' || page.pathname !== '/category/data' ||
        page.searchParams.get('pageNo') !== '1') return null;
    const tid = JSON.parse(page.searchParams.get('params'))?.type;
    if (typeof tid !== 'string' || !tid) return null;
    const rows = JSON.parse(body.toString('utf8'))?.data?.filterData?.filter?.filterData;
    if (!Array.isArray(rows)) return null;
    const groups = [];
    for (const { filterType: key, subFilter } of rows) {
      if (!key || key === 'type' || !Array.isArray(subFilter)) continue;
      const value = subFilter.filter(opt => opt?.title).map(opt => ({
        n: opt.title, v: String(opt.value ?? '')
      }));
      if (value.length > 1) groups.push({ key, name: value[0].n, value });
    }
    return groups.length ? { tid, groups } : null;
  } catch {
    // 非预期响应交给站点脚本处理，沿用上次可用的筛选。
    return null;
  }
}

module.exports = { readYoukuFilters };
