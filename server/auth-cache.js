// Short-lived cache for successful GET auth resolution (user + tool +
// module permission checks). Polling screens hit auth every few seconds;
// without this each tick paid 2-3 extra DB queries before the handler.
// Writes never use the cache, so permission/role changes apply instantly
// to mutations and within the TTL to reads. Keyed by session-token hash +
// tool + module: never shared across users, companies or modules.
export function createAuthCache({ttlMs = 15000, maxEntries = 5000,
  now = () => Date.now()} = {}) {
  const entries = new Map();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (now() - hit.at >= ttlMs) { entries.delete(key); return null; }
      return hit.user;
    },
    set(key, user) {
      entries.set(key, {at: now(), user: {...user}});
      if (entries.size > maxEntries) {
        const at = now();
        for (const [k, v] of entries) if (at - v.at >= ttlMs) entries.delete(k);
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      }
    },
    size: () => entries.size,
    clear: () => entries.clear()
  };
}
