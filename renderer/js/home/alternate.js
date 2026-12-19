// Only offer a choice. A similar display name does not imply the same library or IDs.
function siteName(name) {
  return String(name || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu,'').replace(/(?:影视|资源)$/,'');
}

export function alternateSite(current, candidates) {
  const name = siteName(current?.name || current?.key);
  if (name.length < 2) return null;
  return candidates.find(site => site && site._ok !== false && site.key &&
    [0,1].includes(Number(site.type)) && /^https?:\/\//i.test(site.api) &&
    site.api !== current.api && siteName(site.name || site.key) === name) || null;
}
