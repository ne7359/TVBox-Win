// 只在 CMS 分类没有原生筛选时使用。用当前页已有的值验证，避免把空响应当作支持。
const dimensions = [
  ['area', '地区', 'vod_area'],
  ['year', '年份', 'vod_year'],
  ['class', '题材', 'vod_class']
];

function values(item, field) {
  const raw = String(item?.[field] ?? '').trim();
  if (field === 'vod_year') return /^(19|20)\d{2}$/.test(raw) ? [raw] : [];
  return raw.split(/[,，、/|;；]+/).map(s => s.trim())
    .filter(s => s && s.length <= 16 && !/^(全部|未知|暂无|其他|-|0)$/.test(s));
}

export function nativeGroups(filters, tid) {
  const groups = Array.isArray(filters) ? filters : filters?.[tid];
  return Array.isArray(groups) ? groups.filter(g => g?.key && Array.isArray(g.value) && g.value.length) : [];
}

export async function discoverFilters(list, tid, request) {
  const checks = await Promise.allSettled(dimensions.map(async ([key, name, field]) => {
    const counts = new Map();
    for (const item of list) {
      for (const v of new Set(values(item, field))) counts.set(v, (counts.get(v) || 0) + 1);
    }
    if (counts.size < 2) return;
    const candidate = [...counts].filter(([, n]) => n < list.length)
      .sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!candidate) return;
    const page = await request({ tid, pg: 1, filter: true, extend: { [key]: candidate } });
    if (page._gatewayStale) return;
    const native = nativeGroups(page.filters, tid);
    if (native.length) return { native };
    if (!page.list?.length || !page.list.every(item => values(item, field).includes(candidate))) return;
    return { key, name, field, list: page.list };
  }));
  const supported = checks.map(check => check.value).filter(Boolean);
  const native = supported.find(result => result.native);
  if (native) return native;
  const samples = list.concat(...supported.map(result => result.list));
  const groups = supported.map(({ key, name, field }) => {
    const options = new Set(samples.flatMap(item => values(item, field)));
    if (key === 'year') {
      for (let y = new Date().getFullYear(); y >= 1990; y--) options.add(String(y));
    }
    const labels = [...options];
    if (key === 'year') labels.sort().reverse();
    return { key, name, value: [{ n: '全部', v: '' }, ...labels.slice(0, 80).map(v => ({ n: v, v }))] };
  });
  return { groups, failed: checks.some(check => check.status === 'rejected') };
}
