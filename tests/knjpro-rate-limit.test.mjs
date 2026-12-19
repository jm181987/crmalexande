import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
const {createKnjproClient, validateConversationAi} = await import('../server/knjpro.js');
const {setKnjproAiPaused, syncKnjproHistory, syncKnjproConversation} =
  await import('../server/knjpro-messaging.js');
const {rateLimitMessage, nextPollDelay, shouldKnjSync, createProviderCache, isIdempotentRetry} =
  await import('../src/rate-limit.js');

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json', ...headers}});

test('KNJ client retries GET on 429 respecting Retry-After (bounded)', async () => {
  const waits = [];
  let calls = 0;
  const client = createKnjproClient({token: 'b'.repeat(64), sleepImpl: async ms => waits.push(ms),
    fetchImpl: async () => (++calls === 1
      ? json({error: 'slow down'}, 429, {'Retry-After': '2'})
      : json({data: {ai_enabled: true}}))});
  const result = await client.getConversationAi('123', '59894920949');
  assert.equal(result.data.ai_enabled, true);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [2000]);
});

test('KNJ client retries AI toggle PATCH on 429 but never a message send', async () => {
  let patchCalls = 0;
  const client = createKnjproClient({token: 'c'.repeat(64), sleepImpl: async () => {},
    fetchImpl: async (url, options) => {
      if (options.method === 'PATCH') {
        return ++patchCalls === 1 ? json({}, 429, {'Retry-After': '1'})
          : json({data: {ai_enabled: true, manual: false}});
      }
      return json({}, 429, {'Retry-After': '1'});
    }});
  const resumed = await client.setConversationAi('123', '59894920949', {ai_enabled: true, paused_until: null});
  assert.equal(resumed.data.ai_enabled, true);
  assert.equal(patchCalls, 2);
  await assert.rejects(
    client.sendMessage('123', {to: '59894920949', type: 'text', text: 'Hola'}),
    e => e.status === 429 && e.code === 'knjpro_rate_limited' && e.retryAfter === 1);
});

test('KNJ client limits concurrency per token across client instances', async () => {
  const token = 'd'.repeat(64);
  let active = 0, peak = 0;
  const fetchImpl = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return json({data: []});
  };
  const a = createKnjproClient({token, fetchImpl, maxConcurrent: 3});
  const b = createKnjproClient({token, fetchImpl, maxConcurrent: 3});
  await Promise.all([...Array(6)].map((_, i) => (i % 2 ? a : b).listConversations('123', {limit: 1})));
  assert.ok(peak <= 3, 'peak concurrency ' + peak);
});

test('validateConversationAi always sends paused_until explicitly', () => {
  assert.deepEqual(validateConversationAi({ai_enabled: true, paused_until: null}),
    {ai_enabled: true, paused_until: null});
  assert.deepEqual(validateConversationAi({ai_enabled: false}),
    {ai_enabled: false, paused_until: null});
});

// --- Pause -> human -> resume -> AI answers on next message (mock engine) ---
function fakeAiDb() {
  const ai = new Map();
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM public.crm_knjpro_contact_ai')) {
      const row = ai.get(params[0] + ':' + params[1]);
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.startsWith('INSERT INTO public.crm_knjpro_contact_ai')) {
      const row = {paused: params[2], remote_applied: params[3], paused_until: null,
        updated_at: new Date().toISOString()};
      ai.set(params[0] + ':' + params[1], row);
      return {rowCount: 1, rows: [row]};
    }
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  return {ai, queryFn};
}

test('pause -> human replies -> resume -> AI answers the next message', async () => {
  const {ai, queryFn} = fakeAiDb();
  const cfg = {instance_id: '123'};
  // Mock KNJ engine: per-conversation manual flag + global switch.
  const engine = {manual: false, globalAi: true, sent: []};
  const client = {
    setConversationAi: async (instance, phone, state) => {
      engine.manual = !state.ai_enabled;
      return {data: {ai_enabled: state.ai_enabled, manual: engine.manual,
        global_ai_enabled: engine.globalAi,
        effective_ai_enabled: engine.globalAi && !engine.manual}};
    },
    getConversationAi: async () => ({data: {ai_enabled: !engine.manual, manual: engine.manual,
      global_ai_enabled: engine.globalAi,
      effective_ai_enabled: engine.globalAi && !engine.manual}})
  };
  const incoming = body => {
    if (engine.manual || !engine.globalAi) return null; // AI silent
    const reply = 'IA: ' + body;
    engine.sent.push(reply);
    return reply;
  };

  const paused = await setKnjproAiPaused('co', '59894920949', true, 'u1', {queryFn, client, cfg});
  assert.equal(paused.paused, true);
  assert.equal(paused.remote_applied, true);
  assert.equal(incoming('quiero un humano'), null, 'AI must not answer while paused');

  engine.sent.push('humano: te atiendo yo'); // human takeover reply

  const resumed = await setKnjproAiPaused('co', '59894920949', false, 'u1', {queryFn, client, cfg});
  assert.equal(resumed.paused, false);
  assert.equal(resumed.remote_applied, true);
  assert.equal(ai.get('co:59894920949').paused, false);
  assert.equal(incoming('¿precio?'), 'IA: ¿precio?', 'AI answers the next message after resume');
});

test('resume that KNJ does not apply is reported honestly, not as active', async () => {
  const {ai, queryFn} = fakeAiDb();
  const cfg = {instance_id: '123'};
  // KNJ keeps reporting manual=true (e.g. stale LID pause) despite the PATCH.
  const client = {
    setConversationAi: async () => ({data: {ai_enabled: false, manual: true, global_ai_enabled: true}}),
    getConversationAi: async () => ({data: {ai_enabled: false, manual: true, global_ai_enabled: true}})
  };
  const result = await setKnjproAiPaused('co2', '59894920949', false, 'u1', {queryFn, client, cfg});
  assert.equal(result.paused, true);
  assert.equal(result.remote_applied, false);
  assert.equal(result.code, 'knjpro_ai_state_mismatch');
  assert.equal(ai.get('co2:59894920949').paused, true, 'local state mirrors reality');
});

test('resume with global AI off surfaces the global switch', async () => {
  const {queryFn} = fakeAiDb();
  const cfg = {instance_id: '123'};
  const client = {
    setConversationAi: async () => ({data: {ai_enabled: true, manual: false,
      global_ai_enabled: false, effective_ai_enabled: false}})
  };
  const result = await setKnjproAiPaused('co3', '59894920949', false, 'u1', {queryFn, client, cfg});
  assert.equal(result.paused, false);
  assert.equal(result.remote_applied, true);
  assert.equal(result.code, 'knjpro_global_ai_disabled');
  assert.equal(result.effective_ai_enabled, false);
});

test('history sync: per-company throttle and partial result on KNJ 429', async () => {
  const cfg = {instance_id: '123'};
  const queryFn = async () => ({rowCount: 0, rows: []});
  let listCalls = 0;
  const client = {
    listConversations: async () => {
      listCalls++;
      return {data: [{phone: '59894920949', pushName: 'María'}], pagination: {next_after: null}};
    },
    listConversationMessages: async () => {
      throw Object.assign(new Error('knjpro_rate_limited'), {status: 429, retryAfter: 30});
    }
  };
  // ensureKnjproContactConversation needs DB rows; stub via queryFn above would
  // fail, so use a conversation row that is skipped (no phone/lid) plus a
  // second page that rate-limits: partial counts must still be returned.
  const pagingClient = {
    listConversations: async (instance, {after} = {}) => {
      listCalls++;
      if (!after) return {data: [{name: 'sin identidad'}], pagination: {next_after: '9'}};
      throw Object.assign(new Error('knjpro_rate_limited'), {status: 429, retryAfter: 30});
    },
    listConversationMessages: client.listConversationMessages
  };
  const partial = await syncKnjproHistory('co-sync', {queryFn, client: pagingClient, cfg});
  assert.equal(partial.partial, true);
  assert.equal(partial.rate_limited, true);
  assert.equal(partial.retry_after, 30);
  const callsAfterFirst = listCalls;
  const throttled = await syncKnjproHistory('co-sync', {queryFn, client: pagingClient, cfg});
  assert.equal(throttled.skipped, 'throttled');
  assert.ok(throttled.retry_after > 0);
  assert.equal(listCalls, callsAfterFirst, 'throttled sync must not call KNJ again');
});

test('conversation sync: throttled and rate-limited results do not throw', async () => {
  const cfg = {instance_id: '123'};
  const queryFn = async () => ({rowCount: 0, rows: []});
  let calls = 0;
  const client = {listConversationMessages: async () => {
    calls++;
    throw Object.assign(new Error('knjpro_rate_limited'), {status: 429, retryAfter: 12});
  }};
  const first = await syncKnjproConversation('co-conv', '59894920949', {queryFn, client, cfg});
  assert.equal(first.skipped, 'rate_limited');
  assert.equal(first.retry_after, 12);
  const second = await syncKnjproConversation('co-conv', '59894920949', {queryFn, client, cfg});
  assert.equal(second.skipped, 'throttled');
  assert.equal(calls, 1);
});

test('client helpers: localized 429, poll backoff, sync gate, provider cache', async () => {
  assert.match(rateLimitMessage('es', 9), /Demasiadas solicitudes.*9 s/);
  assert.match(rateLimitMessage('pt', 9), /Muitas solicitações.*9 s/);
  assert.match(rateLimitMessage('en', 9), /Too many requests.*9 s/);
  assert.equal(nextPollDelay({baseMs: 5000, failures: 0}), 5000);
  assert.equal(nextPollDelay({baseMs: 5000, failures: 1}), 10000);
  assert.ok(nextPollDelay({baseMs: 5000, failures: 1, retryAfterSeconds: 42}) >= 42000);
  assert.equal(shouldKnjSync({lastAt: 0, now: 1000000, hidden: false}), true);
  assert.equal(shouldKnjSync({lastAt: 999000, now: 1000000, hidden: false}), false);
  assert.equal(shouldKnjSync({lastAt: 0, now: 1000000, hidden: true}), false);
  assert.equal(isIdempotentRetry('/conversations/x/knjpro-ai', 'PUT'), true);
  assert.equal(isIdempotentRetry('/conversations/x/knjpro-sync', 'POST'), true);
  assert.equal(isIdempotentRetry('/conversations/x/knjpro-send', 'POST'), false);

  let loads = 0, now = 1000;
  const cache = createProviderCache(async () => ({provider: 'knjpro', n: ++loads}),
    {ttlMs: 30000, now: () => now});
  assert.equal((await cache.get()).n, 1);
  assert.equal((await cache.get()).n, 1, 'cached within TTL');
  now += 31000;
  assert.equal((await cache.get()).n, 2, 'reloads after TTL');
  cache.set({provider: 'evolution'});
  assert.equal((await cache.get()).provider, 'evolution');
  cache.invalidate();
  assert.equal((await cache.get()).n, 3);
});
