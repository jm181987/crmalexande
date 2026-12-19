import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  agentDisplayName, derivationMessage, botReplyNamesAgent,
  signHumanMessage, maybeSendDerivationNotice, DEFAULT_AREA_RULES
} from '../server/agent-areas.js';
import {normalizeKnjproWebhook} from '../server/knjpro.js';
import {storeKnjproEvent} from '../server/knjpro-messaging.js';
import {messageIdentity} from '../src/message-identity.js';
import {attentionLabel} from '../src/attention-label.js';

const EXACT = 'Te derivo con Ana, de Bazar, que continúa tu atención.';

test('derivation message: real first name + area, never generic/invented', () => {
  assert.equal(derivationMessage('Ana Pérez', 'Bazar'), EXACT);
  assert.equal(derivationMessage('Ana', 'Bazar'), EXACT);
  assert.equal(derivationMessage(null, 'Bazar'), null);
  assert.equal(derivationMessage('', 'Bazar'), null);
  assert.equal(derivationMessage('Agente', 'Bazar'), null);
  assert.equal(derivationMessage('Responsable', 'Bazar'), null);
  assert.equal(derivationMessage('Ana', null), null);
  assert.equal(agentDisplayName('  María   José  '), 'María');
  assert.ok(botReplyNamesAgent(EXACT, 'Ana Pérez', 'Bazar'));
  assert.ok(!botReplyNamesAgent('Te derivo al sector de Bazar.', 'Ana', 'Bazar'));
});

test('human signature: short real name, no double sign, no generic', () => {
  assert.equal(signHumanMessage('Hola, ya lo reviso', 'Ana Pérez'),
    'Hola, ya lo reviso\n— Ana');
  assert.equal(signHumanMessage('Hola\n— Ana', 'Ana Pérez'), 'Hola\n— Ana');
  assert.equal(signHumanMessage('Soy Ana, hola', 'Ana Pérez'), 'Soy Ana, hola');
  assert.equal(signHumanMessage('Hola', 'Agente'), 'Hola');
  assert.equal(signHumanMessage('Hola', null), 'Hola');
});

// Minimal DB for maybeSendDerivationNotice; captures SQL to prove the
// company scoping (multiempresa: agent only from the same company).
function noticeDb(row) {
  const sent = [], queries = [];
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    queries.push(s);
    if (s.includes('u.name AS assignee_name')) {
      return {rowCount: row ? 1 : 0, rows: row ? [{...row}] : []};
    }
    if (s.includes('sender_id IS NOT NULL')) return {rowCount: 0, rows: []};
    if (s.includes("m.direction='outbound' AND m.body=$3")) {
      const hit = sent.includes(params[2]);
      return {rowCount: hit ? 1 : 0, rows: hit ? [{id: 'm1'}] : []};
    }
    if (s.includes('crm_contact_consents')) {
      return {rowCount: 1, rows: [{opted_in: true}]};
    }
    if (s.includes('crm_agent_area_rules')) {
      return {rowCount: 1, rows: [{area_name: 'Bazar'}]};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 100));
  };
  return {sent, queries, queryFn,
    send: async text => { sent.push(text); }};
}
const assignedRow = extra => ({
  assignee_id: 'agent-ana', assignment_area: 'Bazar',
  assignment_confidence: 0.9, assignment_source: 'area',
  assignment_updated_at: new Date().toISOString(),
  attention_mode: 'ai', contact_id: 'contact-1',
  assignee_name: 'Ana Pérez', ...extra});

test('>=65% with agent: client gets name+area once, deduped after', async () => {
  const {sent, queries, queryFn, send} = noticeDb(assignedRow());
  const args = {companyId: 'co-a', conversationId: 'conv-1',
    routing: {routed: true, changed: true, agent_id: 'agent-ana',
      agent_name: 'Ana Pérez', area: 'Bazar', confidence: 0.9},
    botText: '¡Perfecto! Te derivo al sector de Bazar para ayudarte.', send};
  const first = await maybeSendDerivationNotice(args, queryFn);
  assert.equal(first.sent, true);
  assert.equal(first.text, EXACT);
  assert.deepEqual(sent, [EXACT]);
  assert.ok(queries.some(s => s.includes('u.company_id=v.company_id') &&
    s.includes('v.company_id=$2')), 'agent resolved inside the company');
  const again = await maybeSendDerivationNotice(args, queryFn);
  assert.equal(again.sent, false);
  assert.equal(again.reason, 'already_sent');
  assert.deepEqual(sent, [EXACT], 'no duplicate derivation message');
});

test('no assigned agent: nothing sent, no invented name', async () => {
  for (const row of [
    assignedRow({assignee_id: null, assignee_name: null}),
    assignedRow({assignee_name: 'Agente'}),
    assignedRow({assignment_confidence: 0.64}),
    assignedRow({attention_mode: 'human'})
  ]) {
    const {sent, queryFn, send} = noticeDb(row);
    const r = await maybeSendDerivationNotice(
      {companyId: 'co-a', conversationId: 'conv-1',
       routing: {routed: false, reason: 'no_agent'},
       botText: 'Te derivo al sector de Bazar.', send}, queryFn);
    assert.equal(r.sent, false);
    assert.deepEqual(sent, []);
  }
});

test('bot already named agent+area: CRM does not repeat it', async () => {
  const {sent, queryFn, send} = noticeDb(assignedRow());
  const r = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-1',
     routing: {routed: true, changed: true, confidence: 0.9},
     botText: EXACT, send}, queryFn);
  assert.equal(r.reason, 'already_named');
  assert.deepEqual(sent, []);
});

test('human takeover: replies identified as agent+area in the CRM', () => {
  assert.equal(messageIdentity(
    {direction: 'outbound', knjpro_origin: 'human', sender_id: 'agent-ana',
     sender_name: 'Ana Pérez', conversation_area: 'Bazar',
     external_id: 'knjpro:3:9'}, 'Cliente', 'es', 'ZARKO CRM').label,
    '👤 Ana Pérez · Bazar');
  assert.equal(messageIdentity(
    {direction: 'outbound', sender_name: 'Ana Pérez',
     conversation_area: 'Bazar', external_id: 'evo:1'}, 'Cliente', 'es').label,
    'Ana Pérez · Bazar');
  assert.equal(attentionLabel(
    {attention_mode: 'human', assignment_area: 'Bazar',
     assignee_name: 'Ana', company_name: 'ZARKO CRM'}, 'es'),
    '👤 Ana · Bazar · Atención humana · IA pausada');
});

// KNJ live bot reply end to end: routing assigns Ana (Bazar) and the
// derivation follow-up is sent on the same channel exactly once.
function knjDb(users) {
  const state = {contacts: [], conversations: [], messages: [], seq: 0,
    derivations: [], users};
  const id = p => p + '-' + (++state.seq);
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('crm_agent_area_settings')) {
      return {rowCount: 1, rows: [{enabled: true, min_confidence: 0.65}]};
    }
    if (s.includes('crm_agent_area_rules') && s.includes('SELECT')) {
      // Bazar was created+activated by the user in Configurar áreas.
      const rows = [...DEFAULT_AREA_RULES,
        {area: 'Bazar', area_name: 'Bazar', enabled: true, priority: 10,
         keywords: ['bazar']}];
      return {rowCount: rows.length, rows};
    }
    if (s.includes('INSERT INTO public.crm_agent_area_rules')) {
      throw new Error('bot routing must never create an area');
    }
    if (s.includes('FROM users u')) {
      const rows = state.users.filter(u => u.company_id === params[0])
        .map(u => ({...u, open_conversations: 0}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('u.name AS assignee_name')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      if (!conv) return {rowCount: 0, rows: []};
      const user = state.users.find(u => u.id === conv.assignee_id &&
        u.company_id === conv.company_id);
      return {rowCount: 1, rows: [{...conv,
        assignee_name: user?.name || null,
        assignment_updated_at: new Date().toISOString(),
        attention_mode: 'ai'}]};
    }
    if (s.includes('sender_id IS NOT NULL')) return {rowCount: 0, rows: []};
    if (s.includes("m.direction='outbound' AND m.body=$3")) {
      const hit = state.derivations.includes(params[2]);
      return {rowCount: hit ? 1 : 0, rows: hit ? [{id: 'd1'}] : []};
    }
    if (s.includes('crm_contact_consents')) {
      return {rowCount: 1, rows: [{opted_in: true}]};
    }
    if (s.includes("custom_fields->>'whatsapp_lid'=$2")) {
      return {rowCount: 0, rows: []};
    }
    if (s.includes("custom_fields->>'whatsapp_push_name'")) {
      const row = state.contacts.find(c => c.company_id === params[0]);
      return {rowCount: row ? 1 : 0, rows: row ? [{...row, push_name: null}] : []};
    }
    if (s.startsWith('INSERT INTO contacts')) {
      const row = {id: id('contact'), company_id: params[0],
        name: params[1], phone: params[2]};
      state.contacts.push(row);
      return {rowCount: 1, rows: [row]};
    }
    if (s.startsWith('UPDATE contacts')) return {rowCount: 1, rows: []};
    if (s.includes('FROM conversations') && s.includes('contact_id=$2')) {
      const rows = state.conversations.filter(c =>
        c.company_id === params[0] && c.contact_id === params[1]);
      return {rowCount: rows.length ? 1 : 0, rows: rows.slice(0, 1)};
    }
    if (s.startsWith('INSERT INTO conversations')) {
      const row = {id: id('conv'), company_id: params[0],
        contact_id: params[1], external_id: params[2], assignee_id: null,
        assignment_area: null, assignment_source: null,
        assignment_manual: false, unread_count: 0};
      state.conversations.push(row);
      return {rowCount: 1, rows: [row]};
    }
    if (s.includes('crm_assign_round_robin')) {
      throw Object.assign(new Error('no function'), {code: '42883'});
    }
    if (s.startsWith('INSERT INTO messages')) {
      const [conversation_id, direction, body, external_id] = params;
      if (state.messages.some(m => m.external_id === external_id)) {
        return {rowCount: 1, rows: [{id: 'dup', inserted: false}]};
      }
      const row = {id: id('msg'), conversation_id, direction, body, external_id};
      state.messages.push(row);
      return {rowCount: 1, rows: [{...row, inserted: true}]};
    }
    if (s.includes("direction='inbound'")) return {rowCount: 0, rows: []};
    if (s.includes('FROM conversations WHERE id=$1 AND company_id=$2')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      return {rowCount: conv ? 1 : 0, rows: conv ? [{...conv}] : []};
    }
    if (s.startsWith('UPDATE conversations SET unread_count=')) {
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE conversations')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      if (!conv || conv.assignment_manual) return {rowCount: 0, rows: []};
      if (s.includes('assignment_source=$7')) {
        conv.assignee_id = params[2];
        conv.assignment_area = params[3];
        conv.assignment_source = params[6];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      } else if (s.includes("assignment_source='area_unassigned'")) {
        if (params[4]) conv.assignee_id = null;
        conv.assignment_area = params[2];
        conv.assignment_source = 'area_unassigned';
        conv.assignment_confidence = params[5];
      }
      return {rowCount: 1, rows: []};
    }
    if (s.includes('crm_assignment_events')) return {rowCount: 1, rows: []};
    throw new Error('unexpected SQL: ' + s.slice(0, 110));
  };
  return {state, queryFn,
    sendDerivation: async text => { state.derivations.push(text); }};
}
const botDerives = id => normalizeKnjproWebhook({
  event: 'message.sent', instance_id: 4,
  message: {id, direction: 'outbound', origin: 'bot',
    contact: {phone: '59894920949', push_name: 'Cliente'},
    body: '¡Perfecto! Te derivo al sector de Bazar para ayudarte.',
    routing: {area: 'Bazar', confidence: 0.9}}});

test('KNJ bot derives to Bazar: Ana assigned, client told name+area once', async () => {
  const {state, queryFn, sendDerivation} = knjDb([
    {id: 'agent-ana', company_id: 'co-a', name: 'Ana Pérez', role: 'agent',
     is_active: true, agent_area: 'Bazar', agent_secondary_areas: []},
    {id: 'agent-otra', company_id: 'co-b', name: 'Beto', role: 'agent',
     is_active: true, agent_area: 'Bazar', agent_secondary_areas: []}]);
  const r = await storeKnjproEvent('co-a', botDerives('b1'),
    {queryFn, touchNow: true, sendDerivation});
  assert.equal(state.conversations[0].assignee_id, 'agent-ana');
  assert.equal(state.conversations[0].assignment_area, 'Bazar');
  assert.equal(r.derivation.sent, true);
  assert.deepEqual(state.derivations, [EXACT]);
  await storeKnjproEvent('co-a', botDerives('b2'),
    {queryFn, touchNow: true, sendDerivation});
  assert.deepEqual(state.derivations, [EXACT], 'second bot reply: no repeat');
});

test('KNJ bot derives but no agent exists: no invented name sent', async () => {
  const {state, queryFn, sendDerivation} = knjDb([]);
  const r = await storeKnjproEvent('co-a', botDerives('b1'),
    {queryFn, touchNow: true, sendDerivation});
  assert.equal(state.conversations[0].assignee_id, null);
  assert.equal(r.derivation.sent, false);
  assert.deepEqual(state.derivations, []);
});

test('every attending AI channel wires derivation + human signature', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  const knj = read('../server/knjpro-messaging.js');
  const builderbot = read('../server/builderbot.js');
  const evolution = read('../server/evolution-instances.js');
  for (const src of [knj, builderbot, evolution]) {
    assert.match(src, /maybeSendDerivationNotice/);
    assert.match(src, /signHumanMessage\(body, ?req\.user\.name\)/);
  }
  // Derivation sends must not pause/blacklist the AI that is deriving.
  assert.match(knj, /sendKnjproText\(companyId, identity\.phone, text\)/);
  assert.match(builderbot, /derivationNoticeBuilderbot/);
  assert.match(evolution, /derivationNoticeEvolution/);
  assert.match(evolution, /markHumanReply/);
});
