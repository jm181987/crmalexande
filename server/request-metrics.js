// Simple per-minute request counting for logs: one aggregated line per
// window instead of a line per request. Keys must be route templates
// (no ids/phones/tokens) so counts stay bounded and log-safe.
export function createRequestCounter({label = 'req-count', windowMs = 60000,
  now = () => Date.now(), log = (...args) => console.log(...args)} = {}) {
  let windowStart = now();
  let counts = new Map();
  let total = 0, limited = 0;
  const flush = () => {
    if (!total) { windowStart = now(); return null; }
    const summary = {window_s: Math.round((now() - windowStart) / 1000), total,
      rate_limited: limited, by_route: Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]))};
    log('[' + label + ']', JSON.stringify(summary));
    counts = new Map(); total = 0; limited = 0; windowStart = now();
    return summary;
  };
  return {
    record(key, {rateLimited = false} = {}) {
      if (now() - windowStart >= windowMs) flush();
      const safe = String(key || 'unknown').slice(0, 120);
      counts.set(safe, (counts.get(safe) || 0) + 1);
      total++;
      if (rateLimited) limited++;
    },
    flush,
    snapshot: () => ({total, rate_limited: limited, by_route: Object.fromEntries(counts)})
  };
}

// Collapse /api/conversations/<uuid>/messages -> /api/conversations/:id/messages
// and KNJ paths with instance/phone segments, for counting only.
export function routeTemplate(path) {
  return String(path || '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/instances\/\d+/g, '/instances/:id')
    .replace(/\/bots\/\d+/g, '/bots/:id')
    .replace(/\/conversations\/\d{8,15}/g, '/conversations/:phone')
    .slice(0, 120);
}
