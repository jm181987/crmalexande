import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
const {visibleChatMessages, newestPageToChronological} = await import('../server/chat-messages.js');
const {createRequestCounter, routeTemplate} = await import('../server/request-metrics.js');
const {getKnjproAiState, invalidateKnjproAiState, ensureKnjproContactConversation,
  storeKnjproEvent, KNJ_HISTORY_SYNC_MIN_INTERVAL_MS, KNJ_CONVERSATION_SYNC_MIN_INTERVAL_MS} =
  await import('../server/knjpro-messaging.js');
const {normalizeKnjproWebhook} = await import('../server/knjpro.js');
const {CHAT_POLL_MS, INCOMING_POLL_MS, mergeMessages, mergeConversationList, lastMessageCursor} =
  await import('../src/chat-sync.js');
const {pollDelayWithJitter, KNJ_SYNC_TTL_MS} = await import('../src/rate-limit.js');

const msg = (id, direction, body, external_id, created_at) =>
  ({id, direction, body, external_id, created_at});

// --- Bug 2: stored but not visible -----------------------------------------

test('chat: newest page is chronological and includes the latest message', () => {
  // SQL now returns DESC LIMIT 500; simulate a >500 thread's newest page.
  const rowsDesc = [msg('m502', 'inbound', 'nuevo', 'knjpro:3:502', '2026-12-18T23:02:00Z'),
    msg('m501', 'outbound', 'bot', 'knjpro:3:501', '2026-12-18T23:01:00Z'),
    msg('m500', 'inbound', 'viejo', 'knjpro:3:500', '2026-12-18T23:00:00Z')];
  assert.deepEqual(newestPageToChronological(rowsDesc).map(m => m.id), ['m500', 'm501', 'm502']);
});

test('chat: KNJ repeated body within 2s stays visible; exact echo collapses', () => {
  const rows = [
    msg('a', 'inbound', 'sí', 'knjpro:3:1', '2026-12-18T23:00:00.000Z'),
    msg('b', 'inbound', 'sí', 'knjpro:3:2', '2026-12-18T23:00:01.000Z'),
    msg('c', 'inbound', 'sí', 'knjpro:3:2', '2026-12-18T23:00:01.500Z'), // echo of b
    msg('d', 'outbound', 'sí', 'knjpro:3:3', '2026-12-18T23:00:01.800Z')
  ];
  assert.deepEqual(visibleChatMessages(rows).map(m => m.id), ['a', 'b', 'd']);
});

test('chat: non-KNJ echo heuristic preserved for other providers', () => {
  const rows = [
    msg('a', 'outbound', 'hola', 'inst:1', '2026-12-18T23:00:00.000Z'),
    msg('b', 'outbound', 'hola', 'inst:2', '2026-12-18T23:00:01.000Z'),
    msg('c', 'outbound', 'hola', 'inst:3', '2026-12-18T23:00:05.000Z')
  ];
  assert.deepEqual(visibleChatMessages(rows).map(m => m.id), ['a', 'c']);
});

test('chat merge: incremental batch appends without duplicates, cursor advances', () => {
  const existing = [msg('1', 'inbound', 'a', 'knjpro:3:1', '2026-12-18T23:00:00Z')];
  const batch = [msg('1', 'inbound', 'a', 'knjpro:3:1', '2026-12-18T23:00:00Z'),
    msg('2', 'outbound', 'bot', 'knjpro:3:2', '2026-12-18T23:00:30Z')];
  const merged = mergeMessages(existing, batch);
  assert.deepEqual(merged.map(m => m.id), ['1', '2']);
  assert.equal(lastMessageCursor(merged), '2');
  assert.equal(mergeMessages(merged, batch).length, 2, 're-poll must not duplicate');
});

test('chat list merge: open thread kept when it falls out of newest 200', () => {
  const prev = [{id: 'open'}, {id: 'x'}];
  const next = [{id: 'y'}, {id: 'z'}];
  assert.deepEqual(mergeConversationList(prev, next, 'open').map(x => x.id), ['y', 'z', 'open']);
  assert.deepEqual(mergeConversationList(prev, next, null).map(x => x.id), ['y', 'z']);
});

test('identity: resolved phone wins over LID contact and LID attaches to it', async () => {
  const seen = [];
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    seen.push(s);
    if (s.includes("custom_fields->>'whatsapp_push_name'") && s.includes('FROM contacts')) {
      return {rowCount: 1, rows: [{id: 'phone-contact', name: 'María', phone: '59894920949', push_name: 'María'}]};
    }
    if (s.includes('whatsapp_lid') && s.startsWith('UPDATE contacts')) return {rowCount: 1, rows: []};
    if (s.includes('FROM conversations')) return {rowCount: 1, rows: [{id: 'conv-phone', assignee_id: null}]};
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  const identity = await ensureKnjproContactConversation('co',
    {phone: '59894920949', lid: '123456789012345', name: 'María'}, queryFn);
  assert.equal(identity.contact_id, 'phone-contact');
  assert.equal(identity.conversation_id, 'conv-phone');
  assert.ok(!seen.some(s => s.includes("whatsapp_lid'=$2") && s.startsWith('SELECT')),
    'LID lookup must not run when the phone contact exists');
});

test('store: live webhook touches updated_at=now(), sync keeps event time', async () => {
  const updates = [];
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM contacts')) return {rowCount: 1, rows: [{id: 'c1', name: 'María', phone: '59894920949', push_name: 'María'}]};
    if (s.includes('FROM conversations')) return {rowCount: 1, rows: [{id: 'conv1', assignee_id: null}]};
    if (s.startsWith('INSERT INTO messages')) return {rowCount: 1, rows: [{id: 'm1'}]};
    if (s.startsWith('UPDATE conversations')) { updates.push(s); return {rowCount: 1, rows: []}; }
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  const event = normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
    message: {id: 1, from: '59894920949', pushName: 'María', body: 'Hola',
      created_at: '2026-12-18T20:00:00Z'}});
  await storeKnjproEvent('co', event, {queryFn, touchNow: true});
  assert.match(updates[0], /updated_at=now\(\)/);
  await storeKnjproEvent('co', {...event, message_id: '2'}, {queryFn, countUnread: false});
  assert.match(updates[1], /GREATEST\(updated_at/);
});

// --- Bug 1: request pressure ------------------------------------------------

test('poll budget: conversations screen well under the old ~34 req/min/tab', () => {
  const perMinute = 60000 / CHAT_POLL_MS + 60000 / INCOMING_POLL_MS;
  assert.ok(perMinute <= 13, 'expected <=13 req/min/tab, got ' + perMinute);
  assert.ok(KNJ_SYNC_TTL_MS >= 15 * 60000);
  assert.ok(KNJ_HISTORY_SYNC_MIN_INTERVAL_MS >= 5 * 60000);
  assert.ok(KNJ_CONVERSATION_SYNC_MIN_INTERVAL_MS >= 5 * 60000);
});

test('poll jitter spreads tabs within +/-20%', () => {
  assert.equal(pollDelayWithJitter(6000, () => 0), 4800);
  assert.equal(pollDelayWithJitter(6000, () => 1), 7200);
  assert.equal(pollDelayWithJitter(6000, () => 0.5), 6000);
});

test('request counter aggregates per minute with safe route templates', () => {
  let now = 1000000;
  const lines = [];
  const counter = createRequestCounter({label: 'req-count api', now: () => now,
    log: (...a) => lines.push(a.join(' '))});
  counter.record('GET /api/conversations/updates');
  counter.record('GET /api/conversations/updates', {rateLimited: true});
  now += 61000;
  counter.record('GET /api/conversations');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[req-count api\].*"total":2.*"rate_limited":1/);
  assert.equal(routeTemplate('/api/conversations/123e4567-e89b-12d3-a456-426614174000/messages'),
    '/api/conversations/:id/messages');
  assert.equal(routeTemplate('/instances/3/conversations/59894920949/ai'),
    '/instances/:id/conversations/:phone/ai');
});

test('KNJ AI state: cached and deduped, invalidated on write', async () => {
  let remoteCalls = 0;
  const ai = new Map();
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM public.crm_knjpro_contact_ai')) {
      const row = ai.get(params[0] + ':' + params[1]);
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.startsWith('INSERT INTO public.crm_knjpro_contact_ai')) {
      const row = {paused: params[2], remote_applied: params[3], paused_until: null};
      ai.set(params[0] + ':' + params[1], row);
      return {rowCount: 1, rows: [row]};
    }
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  const client = {getConversationAi: async () => {
    remoteCalls++;
    await new Promise(r => setTimeout(r, 5));
    return {data: {ai_enabled: true, manual: false, global_ai_enabled: true}};
  }};
  const deps = {queryFn, client, cfg: {instance_id: '123'}, useCache: true};
  invalidateKnjproAiState('co-cache', '59894920949');
  const [a, b] = await Promise.all([
    getKnjproAiState('co-cache', '59894920949', deps),
    getKnjproAiState('co-cache', '59894920949', deps)]);
  assert.equal(a.paused, false);
  assert.equal(b.paused, false);
  assert.equal(remoteCalls, 1, 'concurrent reads share one KNJ call');
  await getKnjproAiState('co-cache', '59894920949', deps);
  assert.equal(remoteCalls, 1, 'cached within TTL');
  invalidateKnjproAiState('co-cache', '59894920949');
  await getKnjproAiState('co-cache', '59894920949', deps);
  assert.equal(remoteCalls, 2, 'invalidation forces a fresh read');
});

// --- Multi-company / multi-user isolation -----------------------------------

const {createTenantCache, tenantKey} = await import('../server/tenant-cache.js');
const {createRequestLimiter} = await import('../server/request-limiter.js');
const {conversationListRows, conversationAgentsRows, chatMessageRows} =
  await import('../server/conversation-queries.js');
const {configByInstance, syncKnjproHistory} = await import('../server/knjpro-messaging.js');
const {createProviderCache} = await import('../src/rate-limit.js');

test('quota: one user exhausting their bucket does not consume another user/company', () => {
  const limiter = createRequestLimiter({windowMs: 60000, now: () => 1000000});
  for (let i = 0; i < 180; i++) assert.equal(limiter.check('read:s:user-a', 180).allowed, true);
  assert.equal(limiter.check('read:s:user-a', 180).allowed, false, 'user A limited');
  assert.equal(limiter.check('read:s:user-b', 180).allowed, true, 'user B (other company) unaffected');
  assert.equal(limiter.check('write:s:user-a', 80).allowed, true, 'write bucket separate');
  assert.equal(limiter.check('read:ip:1.2.3.4', 180).allowed, true, 'unauthenticated IP bucket separate');
});

test('tenant cache: keyed by company+user, dedupes in-flight, no cross-tenant read', async () => {
  const cache = createTenantCache({ttlMs: 60000});
  let loads = 0;
  const loaderFor = company => async () => { loads++; await new Promise(r => setTimeout(r, 5)); return {company}; };
  const [a1, a2, b1] = await Promise.all([
    cache.get(tenantKey('co-a', 'u1', 'conv-list'), loaderFor('co-a')),
    cache.get(tenantKey('co-a', 'u1', 'conv-list'), loaderFor('co-a')),
    cache.get(tenantKey('co-b', 'u1', 'conv-list'), loaderFor('co-b'))]);
  assert.equal(a1.company, 'co-a');
  assert.equal(a2.company, 'co-a');
  assert.equal(b1.company, 'co-b', 'same user id in another company gets its own payload');
  assert.equal(loads, 2, 'same tenant deduped, other tenant loaded separately');
  const agentView = await cache.get(tenantKey('co-a', 'agent-9', 'conv-list'), loaderFor('co-a-agent'));
  assert.equal(agentView.company, 'co-a-agent', 'agent-scoped list is a different entry');
});

test('chat queries: other company conversation/cursor invisible, params tenant-scoped', async () => {
  const calls = [];
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    calls.push([s, params]);
    if (s.includes('FROM conversations v JOIN contacts c')) {
      // Identity lookup only matches when company matches the conversation.
      const owned = params[0] === 'conv-a' && params[1] === 'co-a';
      return owned
        ? {rowCount: 1, rows: [{contact_id: 'ct-a', phone: '59894920949', lid: null}]}
        : {rowCount: 0, rows: []};
    }
    if (s.includes('SELECT v.id FROM conversations')) {
      return {rowCount: 1, rows: [{id: params[0]}]};
    }
    if (s.includes('FROM messages m JOIN conversations v') && s.includes('WHERE m.id=$1')) {
      return {rowCount: 0, rows: []}; // foreign cursor not found in this tenant
    }
    if (s.includes('FROM messages m')) {
      return {rowCount: 1, rows: [{id: 'm-a', direction: 'inbound', body: 'hola A',
        external_id: 'knjpro:3:1', created_at: '2026-12-18T23:00:00Z'}]};
    }
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  const userA = {id: 'u-a', company_id: 'co-a', role: 'owner'};
  const userB = {id: 'u-b', company_id: 'co-b', role: 'owner'};
  assert.equal(await chatMessageRows(userB, 'conv-a', null, queryFn), null,
    'company B must not see company A conversation');
  const own = await chatMessageRows(userA, 'conv-a', 'foreign-message-id', queryFn);
  assert.deepEqual(own.rows.map(m => m.id), ['m-a']);
  const cursorCall = calls.find(([s]) => s.includes('WHERE m.id=$1'));
  assert.deepEqual(cursorCall[1], ['foreign-message-id', 'co-a'], 'cursor lookup is tenant-scoped');
  const threadCall = calls.filter(([s]) => s.includes('FROM messages m')).at(-1);
  assert.equal(threadCall[1][1], 'co-a', 'sibling merge stays inside the company');
});

test('list/agents caches: two companies and two agents never share payloads', async () => {
  let listLoads = 0;
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM conversations v')) { listLoads++; return {rows: [{id: 'conv-' + params[0] + (params[1] ? '-' + params[1] : '')}]}; }
    if (s.includes('FROM users')) return {rows: [{id: 'agent-' + params[0]}]};
    throw new Error('Unexpected SQL: ' + s.slice(0, 100));
  };
  const ownerA = {id: 'u1', company_id: 'co-a', role: 'owner'};
  const ownerB = {id: 'u1', company_id: 'co-b', role: 'owner'};
  const agentA = {id: 'ag1', company_id: 'co-a', role: 'agent'};
  assert.equal((await conversationListRows(ownerA, queryFn))[0].id, 'conv-co-a');
  assert.equal((await conversationListRows(ownerA, queryFn))[0].id, 'conv-co-a');
  assert.equal((await conversationListRows(ownerB, queryFn))[0].id, 'conv-co-b');
  assert.equal((await conversationListRows(agentA, queryFn))[0].id, 'conv-co-a-ag1');
  assert.equal(listLoads, 3, 'repeat same tenant cached; other company/agent loaded separately');
  assert.equal((await conversationAgentsRows(ownerA, queryFn))[0].id, 'agent-co-a');
  assert.equal((await conversationAgentsRows(ownerB, queryFn))[0].id, 'agent-co-b');
});

test('KNJ AI cache + sync throttle: isolated per company for the same phone', async () => {
  let remoteCalls = 0;
  const ai = new Map();
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM public.crm_knjpro_contact_ai')) {
      const row = ai.get(params[0] + ':' + params[1]);
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.startsWith('INSERT INTO public.crm_knjpro_contact_ai')) {
      const row = {paused: params[2], remote_applied: params[3], paused_until: null};
      ai.set(params[0] + ':' + params[1], row);
      return {rowCount: 1, rows: [row]};
    }
    return {rowCount: 0, rows: []};
  };
  const client = {getConversationAi: async () => {
    remoteCalls++;
    return {data: {ai_enabled: true, manual: false, global_ai_enabled: true}};
  }};
  const deps = {queryFn, client, cfg: {instance_id: '123'}, useCache: true};
  invalidateKnjproAiState('co-a', '59894920949');
  invalidateKnjproAiState('co-b', '59894920949');
  await getKnjproAiState('co-a', '59894920949', deps);
  await getKnjproAiState('co-a', '59894920949', deps);
  await getKnjproAiState('co-b', '59894920949', deps);
  assert.equal(remoteCalls, 2, 'company B does not reuse company A cached AI state');

  let listCalls = 0;
  const syncClient = {listConversations: async () => {
    listCalls++;
    return {data: [], pagination: {next_after: null}};
  }};
  const first = await syncKnjproHistory('co-a', {queryFn, client: syncClient, cfg: {instance_id: '1'}});
  const throttledA = await syncKnjproHistory('co-a', {queryFn, client: syncClient, cfg: {instance_id: '1'}});
  const firstB = await syncKnjproHistory('co-b', {queryFn, client: syncClient, cfg: {instance_id: '2'}});
  assert.equal(first.skipped, undefined);
  assert.equal(throttledA.skipped, 'throttled');
  assert.equal(firstB.skipped, undefined, 'company B sync not throttled by company A');
  assert.equal(listCalls, 2);
});

test('webhook instance resolution: correct company, duplicate instance fails closed', async () => {
  const row = company_id => ({company_id, knj_company_id: 2, bot_id: 3, instance_id: 3,
    api_token_encrypted: null, enabled: true, webhook_url: null,
    webhook_secret_encrypted: null, commercial_phone: null});
  const single = async () => ({rowCount: 1, rows: [row('co-a')]});
  assert.equal((await configByInstance('3', single)).company_id, 'co-a');
  const duplicate = async () => ({rowCount: 2, rows: [row('co-a'), row('co-b')]});
  assert.equal(await configByInstance('3', duplicate), null,
    'same instance in two companies must not deliver to either');
});

test('frontend provider cache: switching tenant does not reuse previous provider', async () => {
  let loads = 0;
  const cache = createProviderCache(async () => ({provider: ++loads === 1 ? 'knjpro' : 'evolution'}));
  assert.equal((await cache.get(false, 'u1:co-a')).provider, 'knjpro');
  assert.equal((await cache.get(false, 'u1:co-a')).provider, 'knjpro');
  assert.equal((await cache.get(false, 'u2:co-b')).provider, 'evolution',
    'other user/company reloads instead of inheriting KNJ provider');
  assert.equal(loads, 2);
});
