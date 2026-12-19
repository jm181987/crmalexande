import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
const {
  normalizeKnjproPhone, knjproPhoneVariants, cleanKnjproName,
  shouldUpdateKnjproContactName, normalizeKnjproWebhook,
  normalizeKnjproHistoryConversation, normalizeKnjproHistoryMessage,
  validateConversationAi, createKnjproClient, knjproInstanceState
} = await import('../server/knjpro.js');
const {
  storeKnjproEvent, ensureKnjproContactConversation, setKnjproAiPaused,
  ensureKnjproAiPausedForHuman, syncKnjproHistory, insertKnjproOutboundMessage
} = await import('../server/knjpro-messaging.js');

test('phone normalization: formats, JIDs, 00 prefix, LID rejected', () => {
  assert.equal(normalizeKnjproPhone('+598 94 920 949'), '59894920949');
  assert.equal(normalizeKnjproPhone('00598-94-920-949'), '59894920949');
  assert.equal(normalizeKnjproPhone('59894920949@s.whatsapp.net'), '59894920949');
  assert.equal(normalizeKnjproPhone('123456789012345@lid'), null);
  assert.equal(normalizeKnjproPhone('123'), null);
  assert.ok(knjproPhoneVariants('5511987654321').includes('551187654321'));
  assert.ok(knjproPhoneVariants('551187654321').includes('5511987654321'));
});

test('name cleaning and manual-name protection', () => {
  assert.equal(cleanKnjproName('  María   Pérez ', '59894920949'), 'María Pérez');
  assert.equal(cleanKnjproName('59894920949', '59894920949'), null);
  assert.equal(cleanKnjproName('+598 94 920 949', '59894920949'), null);
  assert.equal(shouldUpdateKnjproContactName('59894920949', '59894920949', 'María', null), true);
  assert.equal(shouldUpdateKnjproContactName('', '59894920949', 'María', null), true);
  assert.equal(shouldUpdateKnjproContactName('Cliente VIP', '59894920949', 'María', null), false);
  assert.equal(shouldUpdateKnjproContactName('María', '59894920949', 'María P.', 'María'), true);
});

test('webhook inbound: pushName and phone aliases are captured', () => {
  const event = normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
    message: {id: 1, from: '+598 94 920 949', pushName: 'María Pérez', body: 'Hola', type: 'text'}});
  assert.equal(event.phone, '59894920949');
  assert.equal(event.name, 'María Pérez');
  assert.equal(event.direction, 'inbound');
  const jid = normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
    message: {id: 2, remoteJid: '59894920949@s.whatsapp.net', push_name: 'María', body: 'Hola'}});
  assert.equal(jid.phone, '59894920949');
  assert.equal(jid.name, 'María');
});

test('webhook outbound: contact is `to`, never our own `from`; bot origin kept', () => {
  const event = normalizeKnjproWebhook({event: 'message.sent', instance_id: 123,
    message: {id: 3, from: '59811111111', to: '59894920949', from_me: true,
      contact: {phone: '59894920949', push_name: 'María'}, origin: 'bot', body: 'Respuesta IA', type: 'text',
      created_at: '2026-12-18T22:00:00Z'}});
  assert.equal(event.direction, 'outbound');
  assert.equal(event.phone, '59894920949');
  assert.equal(event.name, 'María');
  assert.equal(event.origin, 'bot');
  assert.equal(event.created_at, '2026-12-18T22:00:00.000Z');
  const followup = normalizeKnjproWebhook({event: 'message.sent', instance_id: 123,
    message: {id: 4, phone: '59894920949', jid: '59894920949@s.whatsapp.net', lid: null,
      contact_name: 'María', direction: 'outbound', origin: 'bot', body: '¿Seguís interesado?',
      type: 'text', media: null, status: 'sent', created_at: '2026-12-18T22:00:00Z'}});
  assert.equal(followup.origin, 'bot');
  assert.equal(followup.phone, '59894920949');
  assert.equal(followup.name, 'María');
});

test('webhook media: video, caption and media_url aliases become CRM marker', () => {
  const event = normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
    message: {id: 5, from: '59894920949', type: 'video', caption: 'Mirá esto',
      mediaUrl: 'https://cdn.example.com/v.mp4', filename: 'v.mp4'}});
  assert.equal(event.type, 'video');
  assert.match(event.body, /^Mirá esto\n\[CRM_MEDIA:video:https:\/\/cdn\.example\.com\/v\.mp4:v\.mp4\]$/);
});

test('history conversation/message normalization with identity', () => {
  const identity = normalizeKnjproHistoryConversation(
    {phone: '+55 11 98765-4321', pushName: 'João', last_message_at: '2026-12-18T00:00:00Z'});
  assert.equal(identity.phone, '5511987654321');
  assert.equal(identity.name, 'João');
  const bot = normalizeKnjproHistoryMessage(
    {id: 9, direction: 'outbound', origin: 'bot', body: 'Bot reply', created_at: '2026-12-18T01:00:00Z'},
    '123', identity.phone, identity.name);
  assert.equal(bot.direction, 'outbound');
  assert.equal(bot.origin, 'bot');
  assert.equal(bot.phone, '5511987654321');
  assert.equal(bot.name, 'João');
});

test('conversation AI pause client uses contract endpoint and validates body', async () => {
  const calls = [];
  const client = createKnjproClient({token: 'a'.repeat(64), fetchImpl: async (url, options) => {
    calls.push([options.method, url, options.body ? JSON.parse(options.body) : null]);
    return new Response(JSON.stringify({data: {phone: '59894920949', ai_enabled: false}}));
  }});
  await client.setConversationAi('123', '+59894920949', {ai_enabled: false, paused_until: null});
  await client.getConversationAi('123', '59894920949');
  assert.deepEqual(calls, [
    ['PATCH', 'https://bots.knjpro.site/api/v1/admin/instances/123/conversations/59894920949/ai',
      {ai_enabled: false, paused_until: null}],
    ['GET', 'https://bots.knjpro.site/api/v1/admin/instances/123/conversations/59894920949/ai', null]
  ]);
  assert.throws(() => validateConversationAi({ai_enabled: 'no'}));
  assert.throws(() => client.setConversationAi('123', '123', {ai_enabled: false}));
});

test('instance state normalization for QR/status/phone', () => {
  assert.deepEqual(
    (({status, phone, connected, qr_available}) => ({status, phone, connected, qr_available}))(
      knjproInstanceState({data: {runtime_status: 'connected', phone: '+598 94 920 949'}})),
    {status: 'connected', phone: '59894920949', connected: true, qr_available: false});
  assert.equal(knjproInstanceState({data: {status: 'awaiting_qr'}}).qr_available, true);
});

// --- Fake DB for store/pause/sync logic ------------------------------------
function fakeDb({roundRobinAssignee = null} = {}) {
  const state = {contacts: [], conversations: [], messages: [], ai: new Map(), seq: 0};
  const id = prefix => prefix + '-' + (++state.seq);
  const queryFn = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes("custom_fields->>'whatsapp_lid'=$2")) {
      const row = state.contacts.find(c => c.company_id === params[0] && c.lid === params[1]);
      return {rowCount: row ? 1 : 0, rows: row ? [{...row, push_name: row.push_name || null}] : []};
    }
    if (s.includes('whatsapp_lid') && s.startsWith('UPDATE contacts')) {
      const row = state.contacts.find(c => c.id === params[0]); row.lid = params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.includes("custom_fields->>'whatsapp_push_name'")) {
      const variants = params[1];
      const row = state.contacts.find(c => c.company_id === params[0] &&
        variants.includes(String(c.phone || '').replace(/\D/g, '')));
      return {rowCount: row ? 1 : 0, rows: row ? [{...row, push_name: row.push_name || null}] : []};
    }
    if (s.startsWith('INSERT INTO contacts')) {
      const row = {id: id('contact'), company_id: params[0], name: params[1], phone: params[2],
        push_name: JSON.parse(params[3]).whatsapp_push_name || null, lid: JSON.parse(params[3]).whatsapp_lid || null, owner_id: null};
      state.contacts.push(row);
      return {rowCount: 1, rows: [row]};
    }
    if (s.startsWith('UPDATE contacts SET phone=')) {
      const row = state.contacts.find(c => c.id === params[0]); row.phone = params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE contacts SET name=')) {
      const row = state.contacts.find(c => c.id === params[0]); row.name = params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.includes('whatsapp_push_name')) {
      const row = state.contacts.find(c => c.id === params[0]); row.push_name = params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE contacts SET owner_id=')) {
      const row = state.contacts.find(c => c.id === params[0]);
      row.owner_id = row.owner_id || params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.includes('FROM conversations') && s.includes('contact_id=$2')) {
      const rows = state.conversations.filter(c => c.company_id === params[0] && c.contact_id === params[1]);
      return {rowCount: rows.length ? 1 : 0, rows: rows.slice(0, 1)};
    }
    if (s.startsWith('INSERT INTO conversations')) {
      const row = {id: id('conv'), company_id: params[0], contact_id: params[1],
        external_id: params[2], assignee_id: null, unread_count: 0, updated_at: new Date(0)};
      state.conversations.push(row);
      return {rowCount: 1, rows: [row]};
    }
    if (s.includes('crm_assign_round_robin')) {
      if (!roundRobinAssignee) throw Object.assign(new Error('no function'), {code: '42883'});
      const row = state.conversations.find(c => c.id === params[1]);
      row.assignee_id = roundRobinAssignee;
      return {rowCount: 1, rows: [{}]};
    }
    if (s.startsWith('SELECT assignee_id FROM conversations')) {
      const row = state.conversations.find(c => c.id === params[0]);
      return {rowCount: row ? 1 : 0, rows: row ? [{assignee_id: row.assignee_id}] : []};
    }
    if (s.startsWith('INSERT INTO messages')) {
      const [conversation_id, direction, body, external_id] = params;
      if (external_id && state.messages.some(m => m.external_id === external_id)) {
        return {rowCount: 0, rows: []};
      }
      const row = {id: id('msg'), conversation_id, direction, body, external_id,
        knjpro_origin: params[4] || null, sender_id: null};
      state.messages.push(row);
      return {rowCount: 1, rows: [row]};
    }
    if (s.startsWith('UPDATE messages SET delivery_status=')) {
      const row = state.messages.find(m => m.external_id === params[0]);
      if (row) row.delivery_status = params[1];
      return {rowCount: row ? 1 : 0, rows: row ? [{id: row.id}] : []};
    }
    if (s.startsWith('UPDATE conversations SET unread_count=')) {
      const row = state.conversations.find(c => c.id === params[0]);
      row.unread_count += params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.includes('FROM public.crm_knjpro_contact_ai')) {
      const row = state.ai.get(params[0] + ':' + params[1]);
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.startsWith('INSERT INTO public.crm_knjpro_contact_ai')) {
      const row = {paused: params[2], remote_applied: params[3], paused_until: null,
        updated_at: new Date().toISOString()};
      state.ai.set(params[0] + ':' + params[1], row);
      return {rowCount: 1, rows: [row]};
    }
    throw new Error('Unexpected SQL in fake DB: ' + s.slice(0, 120));
  };
  return {state, queryFn};
}
const company = 'company-1';
const inbound = (id, extra = {}) => normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
  message: {id, from: '59894920949', pushName: 'María Pérez', body: 'Hola ' + id, ...extra}});

test('store: creates contact with real name+phone, dedupes redelivery', async () => {
  const {state, queryFn} = fakeDb();
  const first = await storeKnjproEvent(company, inbound(1), {queryFn});
  assert.equal(first.stored, true);
  assert.equal(state.contacts[0].name, 'María Pérez');
  assert.equal(state.contacts[0].phone, '59894920949');
  assert.equal(state.conversations[0].unread_count, 1);
  const again = await storeKnjproEvent(company, inbound(1), {queryFn});
  assert.equal(again.stored, false);
  assert.equal(state.messages.length, 1);
  assert.equal(state.contacts.length, 1);
  assert.equal(state.conversations[0].unread_count, 1);
});

test('store: placeholder name updated, manual name preserved, phone variant deduped', async () => {
  const {state, queryFn} = fakeDb();
  state.contacts.push({id: 'c1', company_id: company, name: '551187654321',
    phone: '+55 11 8765-4321', push_name: null, owner_id: null});
  await ensureKnjproContactConversation(company, {phone: '5511987654321', name: 'João'}, queryFn);
  assert.equal(state.contacts.length, 1);
  assert.equal(state.contacts[0].name, 'João');
  assert.equal(state.contacts[0].phone, '5511987654321');
  state.contacts[0].name = 'Cliente VIP';
  await ensureKnjproContactConversation(company, {phone: '5511987654321', name: 'João Silva'}, queryFn);
  assert.equal(state.contacts[0].name, 'Cliente VIP');
  assert.equal(state.contacts.length, 1);
});

test('store: bot outbound visible with origin, no unread; round robin assigns', async () => {
  const {state, queryFn} = fakeDb({roundRobinAssignee: 'agent-1'});
  const bot = normalizeKnjproWebhook({event: 'message.sent', instance_id: 123,
    message: {id: 7, to: '59894920949', contact: {phone: '59894920949', push_name: 'María'},
      origin: 'bot', body: 'Respuesta del bot'}});
  const result = await storeKnjproEvent(company, bot, {queryFn});
  assert.equal(result.stored, true);
  assert.equal(state.messages[0].direction, 'outbound');
  assert.equal(state.messages[0].knjpro_origin, 'bot');
  assert.equal(state.conversations[0].unread_count, 0);
  assert.equal(state.conversations[0].assignee_id, 'agent-1');
  assert.equal(state.contacts[0].owner_id, 'agent-1');
});

test('AI pause: remote applied, missing endpoint recorded, human takeover pauses', async () => {
  const {state, queryFn} = fakeDb();
  const cfg = {instance_id: '123'};
  const calls = [];
  const client = {setConversationAi: async (instance, phone, ai) => { calls.push([instance, phone, ai]); return {data: {ai_enabled: ai.ai_enabled, manual: !ai.ai_enabled, global_ai_enabled: true, effective_ai_enabled: ai.ai_enabled}}; }};
  const paused = await setKnjproAiPaused(company, '+598 94 920 949', true, 'user-1', {queryFn, client, cfg});
  assert.equal(paused.remote_applied, true);
  assert.deepEqual(calls, [['123', '59894920949', {ai_enabled: false, paused_until: null}]]);
  // Already paused+applied: human send does not call KNJ again.
  const ensured = await ensureKnjproAiPausedForHuman(company, '59894920949', 'user-1', {queryFn, client, cfg});
  assert.equal(ensured.paused, true);
  assert.equal(calls.length, 1);
  // Endpoint not deployed yet: desired state recorded, honestly flagged.
  const missing = {setConversationAi: async () => { throw Object.assign(new Error('nf'), {status: 404}); }};
  const desired = await setKnjproAiPaused(company, '59811111111', true, 'user-1',
    {queryFn, client: missing, cfg});
  assert.equal(desired.remote_applied, false);
  assert.equal(desired.code, 'knjpro_ai_pause_unsupported');
  assert.equal(state.ai.get(company + ':59811111111').paused, true);
  // Other KNJ failures propagate so the human send can be blocked.
  const broken = {setConversationAi: async () => { throw Object.assign(new Error('boom'), {status: 500}); }};
  await assert.rejects(
    ensureKnjproAiPausedForHuman(company, '59822222222', 'user-1', {queryFn, client: broken, cfg}),
    /knjpro_http_500/);
});

test('history sync: contacts, names, bot replies; idempotent; no unread inflation', async () => {
  const {state, queryFn} = fakeDb();
  const client = {
    listConversations: async () => ({data: [{phone: '59894920949', pushName: 'María Pérez'}],
      pagination: {next_after: null}}),
    listConversationMessages: async () => ({data: [
      {id: 1, direction: 'inbound', body: 'Hola', created_at: '2026-12-18T10:00:00Z'},
      {id: 2, direction: 'outbound', origin: 'bot', body: 'Bot', created_at: '2026-12-18T10:01:00Z'}
    ]})
  };
  const cfg = {instance_id: '123'};
  const first = await syncKnjproHistory(company, {queryFn, client, cfg});
  assert.deepEqual(first, {conversations: 1, messages: 2, stored: 2,
    routing: {assigned: 0, general_queue: 0, no_agent: 0, skipped: 1}});
  assert.equal(state.contacts[0].name, 'María Pérez');
  assert.equal(state.messages[1].knjpro_origin, 'bot');
  assert.equal(state.conversations[0].unread_count, 0);
  const second = await syncKnjproHistory(company, {queryFn, client, cfg});
  assert.equal(second.stored, 0);
  assert.equal(state.messages.length, 2);
});

test('outbound insert claims raced bot echo for the human (no duplicate)', async () => {
  const seen = [];
  const queryFn = async sql => { seen.push(sql); return {rowCount: 1, rows: [{id: 'm1'}]}; };
  await insertKnjproOutboundMessage(
    {conversationId: 'c1', senderId: 'u1', body: 'Hola', externalId: 'knjpro:123:9', origin: 'human'},
    queryFn);
  assert.match(seen[0], /ON CONFLICT \(external_id\)/);
  assert.match(seen[0], /sender_id=COALESCE\(messages\.sender_id,EXCLUDED\.sender_id\)/);
});

test('contract PR35: LID-only message keeps identity without fake phone', async () => {
  const event = normalizeKnjproWebhook({event: 'message.received', instance_id: 123,
    message: {id: 20, contact: null, phone: null, jid: '123456789012@lid', lid: '123456789012',
      contact_name: 'Ana', direction: 'inbound', body: 'Hola', type: 'text', media: null,
      origin: 'contact', status: 'received', created_at: '2026-12-18T22:00:00Z'}});
  assert.equal(event.phone, null);
  assert.equal(event.lid, '123456789012');
  assert.equal(event.name, 'Ana');
  assert.equal(event.origin, 'contact');
  const {state, queryFn} = fakeDb();
  // fake DB: lid lookup by custom_fields, then insert
  const result = await storeKnjproEvent(company, event, {queryFn}).catch(e => ({error: e.message}));
  assert.equal(result.error, undefined, result.error);
  assert.equal(state.contacts[0].phone, null);
  assert.equal(state.contacts[0].name, 'Ana');
  assert.equal(state.messages.length, 1);
});

test('contract PR35: pause_ai in send payload, history AI state', async () => {
  const {validateMessage} = await import('../server/knjpro.js');
  assert.deepEqual(validateMessage({to: '59894920949', type: 'text', text: 'Hola', pause_ai: true}),
    {to: '59894920949', type: 'text', text: 'Hola', pause_ai: true});
  assert.throws(() => validateMessage({to: '59894920949', type: 'text', text: 'Hola', pause_ai: 'yes'}));
  const identity = normalizeKnjproHistoryConversation(
    {phone: '59894920949', contact_name: 'María', origin: 'bot',
     ai_enabled: false, manual: true, paused_until: '2026-12-19T00:00:00Z'});
  assert.equal(identity.paused, true);
  assert.equal(identity.manual, true);
  assert.equal(identity.paused_until, '2026-12-19T00:00:00.000Z');
});
