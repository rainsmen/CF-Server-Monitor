export function normalizeServerSource(source) {
  return String(source || '').trim().replace(/\/+$/, '');
}

export function getServerCompositeKey(serverId, source = '') {
  const id = String(serverId || '').trim();
  const normalizedSource = normalizeServerSource(source);
  return `${normalizedSource}::${id}`;
}
