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
