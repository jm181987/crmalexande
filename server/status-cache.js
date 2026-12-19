// Short TTL cache + in-flight dedupe for upstream status checks
// (Evolution connectionState). Many tabs/users asking for the same
// instance status share one upstream call and one DB write per TTL
// window instead of multiplying requests against Evolution and the
// CRM limiter. Errors are never cached.
export const EVOLUTION_STATUS_TTL_MS = 20000;
export function createStatusCache({ttlMs = EVOLUTION_STATUS_TTL_MS, now = () => Date.now(), maxEntries = 500} = {}) {
  const entries = new Map();
  return {
    async get(key, loader) {
      const hit = entries.get(key);
      if (hit?.value !== undefined && now() - hit.at < ttlMs) return {...hit.value, cached: true};
      if (hit?.pending) return hit.pending;
      const pending = Promise.resolve().then(loader).then(value => {
        entries.set(key, {value, at: now()});
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
        return value;
      }).catch(error => { entries.delete(key); throw error; });
      entries.set(key, {pending, at: now()});
      return pending;
    },
    invalidate(key) { entries.delete(key); },
    get size() { return entries.size; }
  };
}
