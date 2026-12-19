// Pure helpers for CRM rate-limit friendliness (KNJ flow + conversation
// polling). No network, no DOM access except through injected values, so the
// logic is unit-testable from tests/.

export const RATE_LIMIT_MESSAGES = {
  es: seconds => 'Demasiadas solicitudes seguidas. Esperá unos segundos y reintentá.' +
    (seconds ? ' (reintento en ~' + seconds + ' s)' : ''),
  pt: seconds => 'Muitas solicitações seguidas. Aguarde alguns segundos e tente novamente.' +
    (seconds ? ' (nova tentativa em ~' + seconds + ' s)' : ''),
  en: seconds => 'Too many requests in a row. Please wait a few seconds and try again.' +
    (seconds ? ' (retry in ~' + seconds + ' s)' : '')
};

export function rateLimitMessage(lang, retryAfterSeconds) {
  const make = RATE_LIMIT_MESSAGES[lang] || RATE_LIMIT_MESSAGES.pt;
  const seconds = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.ceil(retryAfterSeconds) : null;
  return make(seconds);
}

export function parseRetryAfterSeconds(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, (at - now) / 1000) : null;
}

// Delay before the next poll tick. Hidden tabs do not poll at all (the caller
// re-checks visibility); after a 429 the server Retry-After wins, otherwise
// exponential backoff from the base interval, capped.
export function nextPollDelay({baseMs, failures = 0, retryAfterSeconds = null, maxMs = 60000} = {}) {
  const base = Math.max(1000, Number(baseMs) || 5000);
  if (!failures) return base;
  const backoff = Math.min(maxMs, base * 2 ** Math.min(failures, 5));
  const retryMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(120000, Math.ceil(retryAfterSeconds * 1000) + 250) : 0;
  return Math.max(backoff, retryMs);
}

// KNJ history sync for one conversation: at most once per TTL per
// conversation, never while the tab is hidden.
export const KNJ_SYNC_TTL_MS = 15 * 60 * 1000;
export function shouldKnjSync({lastAt = 0, now = Date.now(), hidden = false, ttlMs = KNJ_SYNC_TTL_MS} = {}) {
  if (hidden) return false;
  return now - (Number(lastAt) || 0) >= ttlMs;
}

// WhatsApp provider lookup cache: the provider rarely changes, yet the
// conversations screen asked for it on every selection/send. Cache with a
// short TTL and in-flight dedupe; invalidate explicitly after saving a new
// provider in Settings.
export const PROVIDER_CACHE_TTL_MS = 30000;
export function createProviderCache(loader, {ttlMs = PROVIDER_CACHE_TTL_MS, now = () => Date.now()} = {}) {
  let value = null, at = 0, pending = null, tenantKey = null;
  return {
    // tenantKey = user/company identity: switching tenant (logout/login or
    // support mode) must never reuse the previous tenant's provider.
    async get(force = false, key = null) {
      if (key !== tenantKey) { tenantKey = key; value = null; at = 0; pending = null; }
      if (!force && value !== null && now() - at < ttlMs) return value;
      if (pending) return pending;
      pending = Promise.resolve()
        .then(loader)
        .then(result => { value = result; at = now(); return result; })
        .finally(() => { pending = null; });
      return pending;
    },
    set(result) { value = result; at = now(); },
    invalidate() { value = null; at = 0; pending = null; },
    peek() { return value; }
  };
}

// Only idempotent requests may be retried after a 429: reads, the KNJ AI
// toggle (sets an explicit desired state) and KNJ history sync (idempotent
// by message id). Sends are never retried automatically.
export function isIdempotentRetry(url, method = 'GET') {
  const verb = String(method || 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return true;
  if (verb === 'PUT' && /\/knjpro-ai$/.test(url)) return true;
  if (verb === 'POST' && /\/knjpro-sync$/.test(url)) return true;
  return false;
}

// Spread synchronized tabs out: +/-20% jitter so N tabs opened together do
// not hit the limiter in the same second every cycle.
export function pollDelayWithJitter(baseMs, random = Math.random) {
  const base = Math.max(1000, Number(baseMs) || 5000);
  return Math.round(base * (0.8 + 0.4 * Math.min(1, Math.max(0, random()))));
}

// In-flight GET dedupe: identical concurrent reads share one network
// request instead of N tabs/components multiplying limiter usage.
export function createInFlightDedupe() {
  const pending = new Map();
  return {
    run(key, loader) {
      if (pending.has(key)) return pending.get(key);
      const promise = Promise.resolve().then(loader).finally(() => pending.delete(key));
      pending.set(key, promise);
      return promise;
    },
    get size() { return pending.size; }
  };
}

// Bounded fan-out with per-item jitter and one 429 retry (Retry-After or
// backoff). Used for Evolution instance status: 30 instances must not fire
// 30 simultaneous requests from every open tab.
export async function mapFanOut(items, fn, {concurrency = 4, jitterMs = 200, random = Math.random,
  sleep = ms => new Promise(r => setTimeout(r, ms))} = {}) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      if (jitterMs > 0) await sleep(Math.round(jitterMs * Math.min(1, Math.max(0, random()))));
      try {
        results[index] = {status: 'fulfilled', value: await fn(list[index], index)};
      } catch (error) {
        if (error?.status === 429) {
          const wait = Number.isFinite(error.retryAfter) && error.retryAfter > 0
            ? Math.min(10000, error.retryAfter * 1000) : 1000 + Math.round(1000 * random());
          await sleep(wait);
          try { results[index] = {status: 'fulfilled', value: await fn(list[index], index)}; continue; }
          catch (retryError) { results[index] = {status: 'rejected', reason: retryError}; continue; }
        }
        results[index] = {status: 'rejected', reason: error};
      }
    }
  };
  await Promise.all(Array.from({length: Math.min(Math.max(1, concurrency), list.length || 1)}, worker));
  return results;
}

// Coalesce bursts of live-update events into one trailing refresh, so a
// burst of incoming chats does not refetch Contacts/Opportunities per event.
export function createCoalescedTrigger(fn, delayMs = 800) {
  let timer = null;
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; fn(); }, delayMs);
    },
    cancel() { if (timer) clearTimeout(timer); timer = null; },
    get pending() { return timer !== null; }
  };
}

// When a hidden tab becomes visible, every poller used to fire at once.
// Spread the resume over ~0.25-2s instead.
export function visibleResumeDelay(random = Math.random) {
  return Math.round(250 + 1750 * Math.min(1, Math.max(0, random())));
}
