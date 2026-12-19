// Short-TTL cache with in-flight dedupe, keyed by an explicit tenant key.
// Callers MUST include company (and user, when the payload is user-scoped)
// in the key: entries are never shared across keys, so one company/user can
// neither read another tenant's cached payload nor stampede the DB when many
// tabs of the same tenant poll at once.
export function createTenantCache({ttlMs = 2000, maxEntries = 5000,
  now = () => Date.now()} = {}) {
  const entries = new Map();
  return {
    async get(key, loader) {
      const hit = entries.get(key);
      if (hit?.pending) return hit.pending;
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const pending = Promise.resolve()
        .then(loader)
        .then(value => { entries.set(key, {at: now(), value}); return value; })
        .catch(e => { entries.delete(key); throw e; });
      entries.set(key, {at: now(), pending});
      if (entries.size > maxEntries) {
        for (const [k, v] of entries) if (now() - v.at >= ttlMs) entries.delete(k);
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      }
      return pending;
    },
    invalidate(key) { entries.delete(key); },
    invalidatePrefix(prefix) {
      for (const k of entries.keys()) if (k.startsWith(prefix)) entries.delete(k);
    },
    size: () => entries.size
  };
}

// Canonical tenant keys: company always, user when payload is user-scoped
// (agents only see their assigned conversations, so their list differs).
export const tenantKey = (companyId, userId, scope) =>
  String(companyId) + ':' + (userId ? String(userId) : '-') + ':' + scope;
