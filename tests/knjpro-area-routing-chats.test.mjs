import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_AREA_RULES} from '../server/agent-areas.js';
import {normalizeKnjproWebhook} from '../server/knjpro.js';
import {storeKnjproEvent, syncKnjproHistory} from '../server/knjpro-messaging.js';

// In-memory DB covering KNJ ingestion + agent-area routing, honouring the
// company filters in the real SQL.
function fakeDb() {
  const state = {contacts: [], conversations: [], messages: [], events: [],
    seq: 0, settingsQueries: 0, enabled: true,
    users: [
      {id: 'a-ventas', company_id: 'co-a', name: 'Ana Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []},
      {id: 'a-soporte', company_id: 'co-a', name: 'Santi Soporte', role: 'agent',
       is_active: true, agent_area: 'Soporte', agent_secondary_areas: []},
      {id: 'b-ventas', company_id: 'co-b', name: 'Beto Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []}
    ]};
  const id = p => p + '-' + (++state.seq);
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('crm_agent_area_settings')) {
      state.settingsQueries++;
      return {rowCount: 1, rows: [{enabled: state.enabled, min_confidence: 0.95}]};
    }
    if (s.includes('crm_agent_area_rules')) {
      return {rowCount: DEFAULT_AREA_RULES.length, rows: DEFAULT_AREA_RULES};
    }
    if (s.includes('FROM users u')) {
      const rows = state.users.filter(u => u.company_id === params[0])
        .map(u => ({...u, open_conversations:
          state.conversations.filter(c => c.assignee_id === u.id).length}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes("custom_fields->>'whatsapp_lid'=$2")) return {rowCount: 0, rows: []};
    if (s.includes("custom_fields->>'whatsapp_push_name'")) {
      const row = state.contacts.find(c => c.company_id === params[0] &&
        params[1].includes(String(c.phone || '').replace(/\D/g, '')));
      return {rowCount: row ? 1 : 0, rows: row ? [{...row, push_name: null}] : []};
    }
    if (s.startsWith('INSERT INTO contacts')) {
      const row = {id: id('contact'), company_id: params[0], name: params[1],
        phone: params[2], owner_id: null};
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
      const row = {id: id('conv'), company_id: params[0], contact_id: params[1],
        external_id: params[2], assignee_id: null, assignment_area: null,
        assignment_source: null, assignment_manual: false, unread_count: 0};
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
      const row = {id: id('msg'), conversation_id, direction, body,
        external_id, created_at: params[5] || new Date().toISOString()};
      state.messages.push(row);
      return {rowCount: 1, rows: [{...row, inserted: true}]};
    }
    if (s.includes("FROM messages WHERE conversation_id=$1 AND direction='inbound'")) {
      const rows = state.messages
        .filter(m => m.conversation_id === params[0] && m.direction === 'inbound')
        .slice(-5).reverse().map(m => ({body: m.body}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('FROM conversations WHERE id=$1 AND company_id=$2')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      return {rowCount: conv ? 1 : 0, rows: conv ? [{...conv}] : []};
    }
    if (s.startsWith('UPDATE conversations SET unread_count=')) {
      const row = state.conversations.find(c => c.id === params[0]);
      if (row) row.unread_count += params[1];
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE conversations')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      if (!conv || conv.assignment_manual) return {rowCount: 0, rows: []};
      if (s.includes('assignment_source=$4')) {
        conv.assignee_id = null;
        conv.assignment_area = params[2];
        conv.assignment_source = params[3];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      } else if (s.includes("assignment_source='general_queue'")) {
        if (s.includes('assignee_id=NULL')) conv.assignee_id = null;
        conv.assignment_area = null;
        conv.assignment_source = 'general_queue';
        conv.assignment_reason = params[2];
        conv.assignment_confidence = params[3];
      } else if (s.includes("assignment_source='area_unassigned'")) {
        if (params[4]) conv.assignee_id = null;
        conv.assignment_area = params[2];
        conv.assignment_source = 'area_unassigned';
        conv.assignment_reason = params[3];
        conv.assignment_confidence = params[5];
      } else if (s.includes("assignment_source='area'")) {
        conv.assignee_id = params[2];
        conv.assignment_area = params[3];
        conv.assignment_source = 'area';
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      }
      return {rowCount: 1, rows: []};
    }
    if (s.includes('crm_assignment_events')) {
      state.events.push(params);
      return {rowCount: 1, rows: []};
    }
    if (s.includes('crm_knjpro_contact_ai')) return {rowCount: 1, rows: [{}]};
    throw new Error('unexpected SQL: ' + s.slice(0, 110));
  };
  return {state, queryFn};
}

const liveInbound = (id, body, from = '59894920949', routing = null) =>
  normalizeKnjproWebhook({event: 'message.received', instance_id: 4,
    message: {id, from, pushName: 'Cliente', body, ...(routing ? {routing} : {})}});

test('KNJ live inbound chat is assigned to the area agent, vague stays queued', async () => {
  const {state, queryFn} = fakeDb();
  await storeKnjproEvent('co-a',
    liveInbound('m1', 'Hola, quiero el precio para comprar'), {queryFn, touchNow: true});
  const conv = state.conversations[0];
  assert.equal(conv.assignee_id, 'a-ventas');
  assert.equal(conv.assignment_area, 'Ventas');
  assert.equal(conv.assignment_source, 'area');

  await storeKnjproEvent('co-a',
    liveInbound('m2', 'hola buenas', '59811111111'), {queryFn, touchNow: true});
  const vague = state.conversations[1];
  assert.equal(vague.assignee_id, null);
  assert.equal(vague.assignment_source, 'general_queue');
});

test('new KNJ message that clarifies the area reclassifies; manual wins', async () => {
  const {state, queryFn} = fakeDb();
  await storeKnjproEvent('co-a',
    liveInbound('m1', 'quiero el precio para comprar'), {queryFn, touchNow: true});
  const conv = state.conversations[0];
  assert.equal(conv.assignee_id, 'a-ventas');
  // Vague follow-up keeps the responsible.
  await storeKnjproEvent('co-a',
    liveInbound('m2', 'gracias'), {queryFn, touchNow: true});
  assert.equal(conv.assignee_id, 'a-ventas');
  // Clarifying message moves it to Soporte.
  await storeKnjproEvent('co-a',
    liveInbound('m3', 'en realidad no funciona, tengo un error de soporte'),
    {queryFn, touchNow: true});
  assert.equal(conv.assignee_id, 'a-soporte');
  assert.equal(conv.assignment_area, 'Soporte');
  // Manual assignment is never overridden.
  conv.assignee_id = 'a-ventas';
  conv.assignment_manual = true;
  conv.assignment_source = 'manual';
  await storeKnjproEvent('co-a',
    liveInbound('m4', 'sigue sin funcionar el soporte, otro error'),
    {queryFn, touchNow: true});
  assert.equal(conv.assignee_id, 'a-ventas');
});

test('imported KNJ history chats get a responsible or general queue, batched', async () => {
  const {state, queryFn} = fakeDb();
  const histories = {
    '59894920949': [
      {id: 'h1', direction: 'in', body: 'hola', created_at: '2026-12-18T10:00:00Z'},
      {id: 'h2', direction: 'in', body: 'quiero el precio y el catalogo para comprar',
       created_at: '2026-12-18T10:01:00Z'}],
    '59822222222': [
      {id: 'h3', direction: 'in', body: 'buenas tardes',
       created_at: '2026-12-18T11:00:00Z'}]
  };
  const client = {
    listConversations: async () => ({data: [
      {phone: '59894920949', name: 'Cliente Ventas'},
      {phone: '59822222222', name: 'Cliente Vago'}]}),
    listConversationMessages: async (instance, phone) =>
      ({data: histories[phone] || []})
  };
  const result = await syncKnjproHistory('co-a',
    {queryFn, client, cfg: {instance_id: '4'}, now: Date.now() + 10 * 60000});
  assert.equal(result.conversations, 2);
  assert.equal(result.routing.assigned, 1);
  assert.equal(result.routing.general_queue, 1);
  const [ventas, vague] = state.conversations;
  assert.equal(ventas.assignee_id, 'a-ventas');
  assert.equal(ventas.assignment_area, 'Ventas');
  assert.equal(vague.assignee_id, null);
  assert.equal(vague.assignment_source, 'general_queue');
  // One settings load for the whole import: no per-chat fan-out.
  assert.equal(state.settingsQueries, 1);
  // Re-import (all duplicates) keeps the same responsible, no bouncing.
  const again = await syncKnjproHistory('co-a',
    {queryFn, client, cfg: {instance_id: '4'}, now: Date.now() + 30 * 60000});
  assert.equal(again.stored, 0);
  assert.equal(state.conversations[0].assignee_id, 'a-ventas');
});


test('duplicate KNJ webhook retries assignment while chat is unassigned', async () => {
  const {state, queryFn} = fakeDb();
  state.enabled = false;
  const event = liveInbound('tv-92', 'Quiero una TV', '59894920949',
    {area: 'Electrónicos', confidence: 0.92});
  await storeKnjproEvent('co-a', event, {queryFn, touchNow: true});
  const conv = state.conversations[0];
  assert.equal(conv.assignee_id, null);
  assert.equal(conv.assignment_source, 'area_unassigned');
  assert.match(conv.assignment_reason, /desactivada/);
  state.enabled = true;
  state.users.push({id: 'a-electronicos', company_id: 'co-a',
    name: 'Elena Electrónicos', role: 'agent', is_active: true,
    agent_area: 'Electrónicos', agent_secondary_areas: []});
  const duplicate = await storeKnjproEvent('co-a', event, {queryFn, touchNow: true});
  assert.equal(duplicate.stored, false);
  assert.equal(conv.assignee_id, 'a-electronicos');
  assert.equal(conv.assignment_source, 'area');
});
