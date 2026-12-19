import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  evaluateAutoReactivation, reactivateConversation,
  runAiReactivationSweep, AI_REACTIVATION_IDLE_MS
} from '../server/ai-reactivation.js';
import {classifyConversation} from '../server/agent-areas.js';
import {shapeAssignmentAlert} from '../server/assignment-alerts.js';

const MIN = 60_000;
const T0 = new Date('2026-12-19T12:00:00Z');
const at = ms => new Date(T0.getTime() + ms).toISOString();

// --- Pure 10-minute rule ---------------------------------------------------
test('auto: >10 min waiting in human pause or queue reactivates', () => {
  const base = {status: 'open', lastInboundAt: at(0), lastDirection: 'inbound'};
  assert.equal(evaluateAutoReactivation(
    {...base, attentionMode: 'human', assigneeId: 'ana',
     now: new Date(T0.getTime() + 11 * MIN)}).reactivate, true);
  assert.equal(evaluateAutoReactivation(
    {...base, attentionMode: 'ai', assigneeId: null,
     now: new Date(T0.getTime() + 11 * MIN)}).reactivate, true);
});

test('auto: 9 min (and exactly 10) does not reactivate', () => {
  const base = {status: 'open', attentionMode: 'human', assigneeId: 'ana',
    lastInboundAt: at(0), lastDirection: 'inbound'};
  for (const mins of [9, 10]) {
    const r = evaluateAutoReactivation(
      {...base, now: new Date(T0.getTime() + mins * MIN)});
    assert.equal(r.reactivate, false);
    assert.equal(r.reason, 'within_10_minutes');
  }
  assert.equal(evaluateAutoReactivation(
    {...base, now: new Date(T0.getTime() + AI_REACTIVATION_IDLE_MS + 1000)})
    .reactivate, true);
});

test('auto: human reply resets the clock; answered customer never waits', () => {
  // Client 12:00, human replies 12:09, client writes again 12:09:30.
  // At 12:10:30 only 1 min of waiting: no reactivation.
  const r = evaluateAutoReactivation({status: 'open',
    attentionMode: 'human', assigneeId: 'ana',
    lastInboundAt: at(9.5 * MIN), lastOutboundAt: at(9 * MIN),
    lastDirection: 'inbound', now: new Date(T0.getTime() + 10.5 * MIN)});
  assert.equal(r.reactivate, false);
  assert.equal(r.reason, 'within_10_minutes');
  // Human answered and client silent for an hour: not waiting.
  const answered = evaluateAutoReactivation({status: 'open',
    attentionMode: 'human', assigneeId: 'ana',
    lastInboundAt: at(0), lastOutboundAt: at(9 * MIN),
    lastDirection: 'outbound', now: new Date(T0.getTime() + 60 * MIN)});
  assert.equal(answered.reactivate, false);
  assert.equal(answered.reason, 'already_answered');
});

test('auto: closed, no customer message, or AI already attending: no', () => {
  const now = new Date(T0.getTime() + 30 * MIN);
  assert.equal(evaluateAutoReactivation({status: 'closed',
    attentionMode: 'human', assigneeId: 'ana', lastInboundAt: at(0),
    lastDirection: 'inbound', now}).reason, 'closed');
  assert.equal(evaluateAutoReactivation({status: 'open',
    attentionMode: 'human', assigneeId: 'ana', now}).reason,
    'no_customer_message');
  assert.equal(evaluateAutoReactivation({status: 'open',
    attentionMode: 'ai', assigneeId: 'ana', lastInboundAt: at(0),
    lastDirection: 'inbound', now}).reason, 'ai_already_attending');
});

test('invented area is rejected, never classified as valid', () => {
  const rules = [{area: 'Bazar', enabled: true, keywords: ['bazar']},
    {area: 'Electrónicos', enabled: true, keywords: ['tv']}];
  const decision = classifyConversation({text: 'quiero cosméticos',
    botText: 'Te derivo al sector de Cosméticos para ayudarte.', rules});
  assert.equal(decision.rejected_area, 'Cosméticos');
  assert.match(decision.rejected_reason, /área no registrada\/inactiva/);
  assert.ok(decision.confidence < 0.65);
});

// --- Fake DB with real routing (agent-areas) -------------------------------
function fakeDb({companyId = 'barao', conv: convExtra = {},
  messages = [], rulesByCompany = null, users = null} = {}) {
  const state = {
    events: [], notices: [], sent: [], pauses: {knj: [], builderbot: []},
    remote: {knj: [], builderbot: []}, candidates: [],
    conv: {id: 'conv-1', company_id: companyId, contact_id: 'contact-1',
      channel: 'whatsapp', external_id: null, status: 'open',
      assignee_id: 'ana', assignment_area: 'Bazar',
      assignment_source: 'area', assignment_reason: null,
      assignment_confidence: 0.9, assignment_manual: true,
      attention_mode: 'human', attention_area: 'Bazar',
      attention_by: 'ana', attention_updated_at: at(0),
      assignment_updated_at: at(0), contact_name: 'Cliente',
      phone: '59894920949', company_name: 'Barão Free Shop',
      assignee_name: 'Ana Pérez', assignee_area: 'Bazar', ...convExtra},
    messages: [...messages],
    rulesByCompany: rulesByCompany || {
      barao: [
        {area: 'Bazar', area_name: 'Bazar', enabled: true, priority: 10,
         keywords: ['bazar']},
        {area: 'Electrónicos', area_name: 'Electrónicos', enabled: true,
         priority: 20, keywords: ['tv', 'smart tv', 'celular']},
        // Cosméticos was never created in Barão: absent on purpose.
      ],
      zarko: [
        {area: 'Ventas', area_name: 'Ventas', enabled: true, priority: 10,
         keywords: ['precio', 'comprar']}
      ]
    },
    users: users || [
      {id: 'ana', company_id: 'barao', name: 'Ana Pérez', role: 'agent',
       is_active: true, agent_area: 'Bazar', agent_secondary_areas: []},
      {id: 'bruno', company_id: 'barao', name: 'Bruno Díaz', role: 'agent',
       is_active: true, agent_area: 'Electrónicos',
       agent_secondary_areas: []},
      {id: 'vera', company_id: 'zarko', name: 'Vera López', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []}
    ]
  };
  const lastOf = dir => [...state.messages]
    .filter(m => m.direction === dir)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  const queryFn = async (sql, args = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('crm_ai_reactivation_candidates')) {
      throw Object.assign(new Error('function does not exist'),
        {code: '42883'});
    }
    if (s.includes("lm.direction='inbound'")) {
      return {rowCount: state.candidates.length, rows: state.candidates};
    }
    if (s.includes('li.id AS last_inbound_id')) {
      const conv = state.conv;
      if (conv.id !== args[0] || conv.company_id !== args[1] ||
          (s.includes('v.assignee_id=$3') && args[2] !== conv.assignee_id)) {
        return {rowCount: 0, rows: []};
      }
      const li = lastOf('inbound'), lo = lastOf('outbound');
      const lm = [...state.messages]
        .filter(m => ['inbound', 'outbound'].includes(m.direction))
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
      return {rowCount: 1, rows: [{...conv,
        last_inbound_id: li?.id || null,
        last_inbound_body: li?.body || null,
        last_inbound_at: li?.created_at || null,
        last_outbound_at: lo?.created_at || null,
        last_direction: lm?.direction || null,
        reactivation_notice_sent: Boolean(li) && state.messages.some(m =>
          m.direction === 'internal' &&
          m.body.startsWith('🤖 IA reactivada') &&
          new Date(m.created_at) > new Date(li.created_at))}]};
    }
    if (s.includes("SET attention_mode='ai'")) {
      if (String(state.conv.attention_updated_at) !== String(args[3])) {
        return {rowCount: 0, rows: []};
      }
      state.conv.attention_mode = 'ai';
      state.conv.assignment_manual = false;
      state.conv.attention_updated_at = new Date().toISOString();
      return {rowCount: 1, rows: [{id: state.conv.id,
        attention_mode: 'ai', attention_area: state.conv.attention_area}]};
    }
    if (s.includes('crm_knjpro_contact_ai')) {
      state.pauses.knj.push(args[2]); return {rowCount: 1, rows: []};
    }
    if (s.includes('crm_builderbot_contact_ai')) {
      state.pauses.builderbot.push(args[2]); return {rowCount: 1, rows: []};
    }
    if (s.includes('crm_agent_area_settings')) {
      return {rowCount: 1, rows: [{enabled: true, min_confidence: 0.65}]};
    }
    if (s.includes('area_name AS area')) {
      const rows = state.rulesByCompany[args[0]] || [];
      return {rowCount: rows.length, rows};
    }
    if (s.includes('SELECT area_name,enabled FROM public.crm_agent_area_rules')) {
      const rows = (state.rulesByCompany[args[0]] || [])
        .map(r => ({area_name: r.area_name, enabled: r.enabled}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('SELECT agent_area,agent_secondary_areas FROM users')) {
      const rows = state.users.filter(u => u.company_id === args[0] &&
        u.role === 'agent' && u.is_active !== false);
      return {rowCount: rows.length, rows};
    }
    if (s.includes('INSERT INTO public.crm_agent_area_rules')) {
      throw new Error('reactivation must never create an area');
    }
    if (s.includes('count(v.id) FILTER')) {
      const rows = state.users.filter(u => u.company_id === args[0])
        .map(u => ({...u, open_conversations: 0}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('assignment_manual FROM conversations')) {
      return {rowCount: 1, rows: [{id: state.conv.id,
        contact_id: state.conv.contact_id,
        assignee_id: state.conv.assignee_id,
        assignment_area: state.conv.assignment_area,
        assignment_source: state.conv.assignment_source,
        assignment_manual: state.conv.assignment_manual}]};
    }
    if (s.includes("SELECT body FROM messages WHERE conversation_id=$1")) {
      const li = lastOf('inbound');
      return {rowCount: li ? 1 : 0, rows: li ? [{body: li.body}] : []};
    }
    if (s.includes('SET assignee_id=$3,assignment_area=$4')) {
      state.conv.assignee_id = args[2];
      state.conv.assignment_area = args[3];
      state.conv.assignment_reason = args[4];
      state.conv.assignment_confidence = args[5];
      state.conv.assignment_source = args[6];
      state.conv.assignment_updated_at = new Date().toISOString();
      const u = state.users.find(x => x.id === args[2]);
      state.conv.assignee_name = u?.name || null;
      return {rowCount: 1, rows: []};
    }
    if (s.includes("assignment_source='general_queue'")) {
      state.conv.assignment_reason = args[2];
      return {rowCount: 1, rows: []};
    }
    if (s.includes('UPDATE contacts SET owner_id')) {
      return {rowCount: 1, rows: []};
    }
    if (s.includes('INSERT INTO public.crm_assignment_events')) {
      state.events.push({id: 'ev-' + (state.events.length + 1),
        company_id: args[0], conversation_id: args[1],
        assignee_id: args[2], area: args[3], source: args[4],
        reason: args[5], confidence: args[6],
        created_at: new Date().toISOString()});
      return {rowCount: 1, rows: []};
    }
    if (s.includes('pg_advisory_xact_lock')) {
      return {rowCount: 1, rows: [{conversation_id: state.conv.id}]};
    }
    if (s.includes('assignment_updated_at,v.attention_mode')) {
      const u = state.users.find(x => x.id === state.conv.assignee_id);
      return {rowCount: 1, rows: [{
        assignee_id: state.conv.assignee_id,
        assignment_area: state.conv.assignment_area,
        assignment_confidence: state.conv.assignment_confidence,
        assignment_source: state.conv.assignment_source,
        assignment_updated_at: state.conv.assignment_updated_at,
        attention_mode: state.conv.attention_mode,
        contact_id: state.conv.contact_id,
        assignee_name: u?.name || null}]};
    }
    if (s.includes('sender_id IS NOT NULL')) return {rowCount: 0, rows: []};
    if (s.includes("m.direction='outbound' AND m.body=$3")) {
      const hit = state.sent.includes(args[2]);
      return {rowCount: hit ? 1 : 0, rows: hit ? [{id: 'm-x'}] : []};
    }
    if (s.includes('crm_contact_consents')) {
      return {rowCount: 1, rows: [{opted_in: true}]};
    }
    if (s.includes("INSERT INTO messages") && s.includes("'internal'")) {
      state.notices.push(args[2]);
      state.messages.push({id: 'notice-' + state.notices.length,
        direction: 'internal', body: args[2],
        created_at: new Date().toISOString()});
      return {rowCount: 1, rows: []};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 120));
  };
  const deps = {
    setKnjproAiPaused: async (c, phone, paused) => {
      state.remote.knj.push(paused);
      return {paused, remote_applied: true};
    },
    setBuilderbotAiPaused: async (c, phone, paused) => {
      state.remote.builderbot.push(paused);
      return {paused, remote_applied: true};
    },
    sendDerivationText: async (companyId, conversationId, phone, text) => {
      state.sent.push(text);
    }
  };
  return {state, queryFn, deps};
}
const inbound = (body, ms) =>
  ({id: 'in-' + ms, direction: 'inbound', body, created_at: at(ms)});
const ana = {id: 'ana', role: 'agent', name: 'Ana Pérez', company_id: 'barao'};

test('manual reactivate: AI attends pending and transfers to another valid area', async () => {
  const {state, queryFn, deps} = fakeDb({
    messages: [inbound('quiero una smart tv', 0)]});
  const r = await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: ana,
     trigger: 'manual', force: true, now: new Date(T0.getTime() + 5 * MIN)},
    queryFn, deps);
  assert.equal(r.reactivated, true);
  assert.equal(r.attention_mode, 'ai');
  assert.equal(state.conv.attention_mode, 'ai');
  assert.equal(state.conv.assignment_manual, false);
  assert.deepEqual(state.remote.knj, [false]);
  assert.deepEqual(state.remote.builderbot, [false]);
  assert.equal(r.routing.routed, true);
  assert.equal(r.routing.area, 'Electrónicos');
  assert.ok(r.routing.confidence >= 0.65);
  assert.equal(state.conv.assignee_id, 'bruno');
  // Client told agent + area; new responsible gets the modal event.
  assert.deepEqual(state.sent,
    ['Te derivo con Bruno, de Electrónicos, que continúa tu atención.']);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].assignee_id, 'bruno');
  const alert = shapeAssignmentAlert(
    {...state.events[0], assignee_name: 'Bruno Díaz'}, 'bruno');
  assert.equal(alert.modal, true);
  assert.equal(shapeAssignmentAlert(
    {...state.events[0], assignee_name: 'Bruno Díaz'}, 'owner-1').modal,
    false);
  assert.match(state.notices[0], /^🤖 IA reactivada por agente Ana/);
  assert.match(state.notices[0], /Bruno Díaz · Electrónicos/);
});

test('manual reactivate: same valid area keeps responsible, names agent+area', async () => {
  const {state, queryFn, deps} = fakeDb({
    messages: [inbound('consulta de bazar', 0)]});
  const r = await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: ana,
     trigger: 'manual', force: true, now: new Date()},
    queryFn, deps);
  assert.equal(r.routing.routed, true);
  assert.equal(r.routing.area, 'Bazar');
  assert.equal(state.conv.assignee_id, 'ana');
  assert.deepEqual(state.sent,
    ['Te derivo con Ana, de Bazar, que continúa tu atención.']);
});

test('manual reactivate: invented area never created or assigned', async () => {
  const {state, queryFn, deps} = fakeDb({
    messages: [inbound('quiero cosméticos', 0)]});
  const r = await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: ana,
     trigger: 'manual', force: true, now: new Date(T0.getTime() + 5 * MIN)},
    queryFn, deps);
  assert.equal(r.reactivated, true);
  assert.equal(r.routing.routed, false);
  assert.equal(state.conv.assignee_id, 'ana');
  assert.notEqual(state.conv.assignment_area, 'Cosméticos');
  assert.deepEqual(state.sent, []);
  assert.equal(state.events.length, 0);
});

test('auto sweep: 11 min human-paused reactivates once, deduped after', async () => {
  const {state, queryFn, deps} = fakeDb({
    messages: [inbound('quiero una smart tv', 0)]});
  state.candidates = [{conversation_id: 'conv-1', company_id: 'barao',
    last_inbound_at: at(0)}];
  const now = new Date(T0.getTime() + 11 * MIN);
  const first = await runAiReactivationSweep(queryFn, {...deps, now});
  assert.equal(first.reactivated, 1);
  assert.equal(state.conv.attention_mode, 'ai');
  assert.equal(state.conv.assignee_id, 'bruno');
  assert.match(state.notices[0],
    /^🤖 IA reactivada automática por 10 min sin respuesta/);
  const second = await runAiReactivationSweep(queryFn, {...deps, now});
  assert.equal(second.reactivated, 0);
  assert.equal(state.notices.length, 1);
  assert.equal(state.sent.length, 1);
});

test('auto: queue chat waiting >10 min reactivates and assigns >=65%', async () => {
  const {state, queryFn, deps} = fakeDb({
    conv: {assignee_id: null, assignment_area: null,
      assignment_source: 'general_queue', attention_mode: 'ai',
      assignee_name: null},
    messages: [inbound('quiero una smart tv', 0)]});
  const r = await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: null,
     trigger: 'auto_idle', now: new Date(T0.getTime() + 11 * MIN)},
    queryFn, deps);
  assert.equal(r.reactivated, true);
  assert.equal(state.conv.assignee_id, 'bruno');
});

test('auto: 9 min, answered, and closed chats do not reactivate', async () => {
  for (const [messages, conv, nowMs, reason] of [
    [[inbound('hola', 0)], {}, 9 * MIN, 'within_10_minutes'],
    [[inbound('hola', 0),
      {id: 'out-1', direction: 'outbound', body: 'ya te respondo',
       created_at: at(9 * MIN)}], {}, 30 * MIN, 'already_answered'],
    [[inbound('hola', 0)], {status: 'closed'}, 30 * MIN, 'closed']
  ]) {
    const {state, queryFn, deps} = fakeDb({messages, conv});
    const r = await reactivateConversation(
      {companyId: 'barao', conversationId: 'conv-1', user: null,
       trigger: 'auto_idle', now: new Date(T0.getTime() + nowMs)},
      queryFn, deps);
    assert.equal(r.reactivated, false);
    assert.equal(r.reason, reason);
    assert.deepEqual(state.remote.knj, []);
    assert.equal(state.notices.length, 0);
  }
});

test('visibility: another agent cannot reactivate; owner can', async () => {
  const {queryFn, deps} = fakeDb({messages: [inbound('hola bazar', 0)]});
  const other = {id: 'bruno', role: 'agent', name: 'Bruno Díaz',
    company_id: 'barao'};
  assert.equal(await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: other,
     trigger: 'manual', force: true}, queryFn, deps), null);
  const owner = {id: 'owner-1', role: 'owner', name: 'Jorge',
    company_id: 'barao'};
  const r = await reactivateConversation(
    {companyId: 'barao', conversationId: 'conv-1', user: owner,
     trigger: 'manual', force: true}, queryFn, deps);
  assert.equal(r.reactivated, true);
});

test('multiempresa: Zarko areas never receive Barão transfers', async () => {
  const {state, queryFn, deps} = fakeDb({companyId: 'zarko',
    conv: {assignee_id: 'vera', assignment_area: 'Ventas',
      attention_area: 'Ventas', assignee_name: 'Vera López',
      assignee_area: 'Ventas', company_name: 'ZARKO CRM'},
    messages: [inbound('quiero una smart tv', 0)]});
  const vera = {id: 'vera', role: 'agent', name: 'Vera López',
    company_id: 'zarko'};
  const r = await reactivateConversation(
    {companyId: 'zarko', conversationId: 'conv-1', user: vera,
     trigger: 'manual', force: true}, queryFn, deps);
  assert.equal(r.reactivated, true);
  // Electrónicos is not an active area in Zarko: no transfer there.
  assert.equal(r.routing.routed, false);
  assert.equal(state.conv.assignee_id, 'vera');
  assert.deepEqual(state.sent, []);
});

test('wiring: scheduler in server, no new frontend polling, SQL idempotent', () => {
  const index = readFileSync(new URL('../server/index.js', import.meta.url),
    'utf8');
  assert.match(index, /startAiReactivationScheduler/);
  assert.match(index, /trigger:'manual',force:true/);
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url),
    'utf8');
  assert.match(main, /document\.hidden/);
  assert.doesNotMatch(main, /ai-reactivation/);
  const sql = readFileSync(
    new URL('../scripts/ai-reactivation.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE INDEX IF NOT EXISTS/);
  assert.match(sql, /crm_ai_reactivation_candidates/);
  assert.doesNotMatch(sql, /CREATE INDEX (?!IF NOT EXISTS)/);
});
