// 别名只用于排除同一后端，不用于认定同名。去重过的 key 优先用订阅原值。
function siteName(site) {
  const name = String(site?.name || '').trim() || site?._origKey || site?.key || '';
  const label = String(name).normalize('NFKC').toLowerCase()
    .replace(/^[\[【]\s*\d+\s*ms(?:[|┃][^\]】]*)?[\]】]/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
  const main = label.replace(/已修复$/, '').replace(/不卡$/, '');
  const stem = main.replace(/(?:[一二三四五六七八九十\d]{1,3}号|(?:线路|备用)[一二三四五六七八九十\d]{0,3})$/u, '');
  const brand = stem.replace(/(?:影视|资源)$/, '');
  if ([...brand].length < 2 || !/\p{L}/u.test(brand)) return null;
  return { label, brand, backup: main !== stem };
}

// 与 CMS 适配器使用同一基址。协议、路径和业务参数不同的接口仍分别检测。
export function endpointKey(site) {
  const api = String(site?._extCmsBase || site?.api || '').trim();
  if (!/^https?:\/\//i.test(api)) return '';
  try {
    const url = new URL(api.replace(/\?(ac|at)=.*$/i, ''));
    if (url.username || url.password) return '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') + '/';
    return url.href;
  } catch { return ''; }
}

// 仅列出可验证的同名 CMS 候选。不同站点不共享影片 ID，也不替换原站点。
export function alternateSites(current, candidates) {
  const name = siteName(current);
  if (!name || !Array.isArray(candidates)) return [];
  const original = endpointKey(current);
  const matches = new Map();
  for (const site of candidates) {
    if (!site?.key || site._ok === false) continue;
    if (![0, 1, '0', '1'].includes(site.type) && !(site._engine === 'cms' && site._extCmsBase)) continue;
    if (site._engine && site._engine !== 'cms') continue;
    if (site._alias && site._alias === current._alias) continue;
    if (site._extSrc && site._extSrc === current._extSrc && site.key === current.key) continue;
    const candidate = siteName(site);
    if (candidate?.brand !== name.brand) continue;
    const endpoint = endpointKey(site);
    if (!endpoint || endpoint === original) continue;
    // 原名、普通同名站、带编号的备用站依次优先。相同优先级保留订阅顺序。
    const rank = candidate.label === name.label ? 0 : candidate.backup ? 2 : 1;
    if (!matches.has(endpoint) || rank < matches.get(endpoint).rank) matches.set(endpoint, { site, rank });
  }
  return [...matches.values()].sort((a, b) => a.rank - b.rank).map(x => x.site);
}

export function alternateSite(current, candidates) {
  return alternateSites(current, candidates)[0] || null;
}
