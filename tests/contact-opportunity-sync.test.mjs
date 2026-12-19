import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DEFAULT_AREA_RULES, routeInboundByArea} from '../server/agent-areas.js';
import {syncContactOpportunity} from '../server/contact-opportunity-sync.js';

// In-memory DB honouring company scoping. The sync statement is one CTE in
// production; here its observable semantics are applied to the state:
// touch/re-own contact, default pipeline+first open stage when missing,
// update the single open opportunity instead of duplicating it.
function fakeDb() {
  const state = {
    seq: 0, contacts: [], conversations: [], pipelines: [], stages: [],
    opportunities: [], events: [],
    users: [
      {id: 'a-ventas', company_id: 'co-a', name: 'Ana Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []},
      {id: 'a-soporte', company_id: 'co-a', name: 'Santi Soporte', role: 'agent',
       is_active: true, agent_area: 'Soporte', agent_secondary_areas: []},
      {id: 'owner-a', company_id: 'co-a', name: 'Owner A', role: 'owner',
       is_active: true, agent_area: null, agent_secondary_areas: []},
      {id: 'b-ventas', company_id: 'co-b', name: 'Beto Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []}
    ]};
  const id = p => p + '-' + (++state.seq);
  const applySync = (companyId, conversationId) => {
    const conv = state.conversations.find(c =>
      c.id === conversationId && c.company_id === companyId);
    if (!conv) return {rowCount: 0, rows: []};
    const contact = state.contacts.find(c =>
      c.id === conv.contact_id && c.company_id === companyId);
    contact.owner_id = conv.assignee_id || contact.owner_id;
    contact.source = contact.source || 'whatsapp';
    contact.updated_at = new Date(Date.now() + state.seq).toISOString();
    contact.custom_fields = {...(contact.custom_fields || {}),
      last_chat_at: contact.updated_at,
      ...(conv.assignment_area ? {assignment_area: conv.assignment_area} : {})};
    let pipe = state.pipelines.filter(p => p.company_id === companyId)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
    if (!pipe) {
      pipe = {id: id('pipe'), company_id: companyId, name: 'Ventas',
        created_at: new Date().toISOString()};
      state.pipelines.push(pipe);
    }
    let stage = state.stages.filter(s => s.pipeline_id === pipe.id &&
      s.status === 'open').sort((a, b) => a.position - b.position)[0];
    if (!stage) {
      stage = {id: id('stage'), pipeline_id: pipe.id, name: 'Novo Lead',
        position: 0, status: 'open'};
      state.stages.push(stage);
    }
    let opp = state.opportunities.find(o => o.company_id === companyId &&
      o.contact_id === contact.id && o.status === 'open' && !o.deleted_at);
    const created = !opp;
    if (!opp) {
      opp = {id: id('opp'), company_id: companyId, pipeline_id: pipe.id,
        stage_id: stage.id, contact_id: contact.id,
        owner_id: conv.assignee_id || contact.owner_id,
        title: contact.name, value: 0, status: stage.status,
        created_at: new Date().toISOString()};
      state.opportunities.push(opp);
    } else {
      opp.owner_id = conv.assignee_id || opp.owner_id;
    }
    opp.updated_at = new Date(Date.now() + (++state.seq)).toISOString();
    return {rowCount: 1, rows: [{conversation_id: conv.id,
      contact_id: contact.id, assignee_id: conv.assignee_id,
      area: conv.assignment_area, contact_owner_id: contact.owner_id,
      opportunity_id: opp.id, opportunity_owner_id: opp.owner_id,
      pipeline_id: opp.pipeline_id, stage_id: opp.stage_id,
      opportunity_created: created}]};
  };
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('pg_advisory_xact_lock')) return applySync(params[0], params[1]);
    if (s.includes('crm_agent_area_settings')) {
      return {rowCount: 1, rows: [{enabled: true, min_confidence: 0.65}]};
    }
    if (s.includes('crm_agent_area_rules') && s.startsWith('SELECT')) {
      return {rowCount: DEFAULT_AREA_RULES.length, rows: DEFAULT_AREA_RULES};
    }
    if (s.includes('FROM users u')) {
      const rows = state.users.filter(u => u.company_id === params[0])
        .map(u => ({...u, open_conversations:
          state.conversations.filter(c => c.assignee_id === u.id).length}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('FROM messages WHERE conversation_id=$1')) {
      return {rowCount: 0, rows: []};
    }
    if (s.includes('FROM conversations WHERE id=$1 AND company_id=$2')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      return {rowCount: conv ? 1 : 0, rows: conv ? [{...conv}] : []};
    }
    if (s.startsWith('UPDATE conversations')) {
      const conv = state.conversations.find(c =>
        c.id === params[0] && c.company_id === params[1]);
      if (!conv || conv.assignment_manual) return {rowCount: 0, rows: []};
      if (s.includes('assignment_source=$7')) {
        conv.assignee_id = params[2];
        conv.assignment_area = params[3];
        conv.assignment_source = params[6];
      } else if (s.includes("assignment_source='general_queue'")) {
        if (s.includes('assignee_id=NULL')) conv.assignee_id = null;
        conv.assignment_area = null;
        conv.assignment_source = 'general_queue';
      }
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE contacts')) return {rowCount: 1, rows: []};
    if (s.includes('crm_assignment_events')) {
      state.events.push(params);
      return {rowCount: 1, rows: []};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 110));
  };
  const addChat = (companyId, name, phone) => {
    const contact = {id: id('contact'), company_id: companyId, name, phone,
      owner_id: 'owner-a', source: 'whatsapp', custom_fields: {}};
    const conv = {id: id('conv'), company_id: companyId,
      contact_id: contact.id, assignee_id: null, assignment_area: null,
      assignment_source: null, assignment_manual: false};
    state.contacts.push(contact);
    state.conversations.push(conv);
    return {contact, conv};
  };
  return {state, queryFn, addChat};
}

test('arriving chat creates contact owner + one open opportunity for assignee and owner', async () => {
  const {state, queryFn, addChat} = fakeDb();
  const {contact, conv} = addChat('co-a', 'Cliente Nuevo', '59894920949');
  const routing = await routeInboundByArea(
    {companyId: 'co-a', conversationId: conv.id,
     text: 'Hola, quiero el precio para comprar'}, queryFn);
  assert.equal(routing.routed, true);
  assert.equal(conv.assignee_id, 'a-ventas');
  // Contactos: responsible is the assigned agent (agent scope sees it,
  // owner/admin see all), area + activity recorded.
  assert.equal(contact.owner_id, 'a-ventas');
  assert.equal(contact.custom_fields.assignment_area, 'Ventas');
  assert.ok(contact.custom_fields.last_chat_at);
  // Oportunidades: exactly one open deal, default pipeline/stage, agent owner.
  assert.equal(state.opportunities.length, 1);
  const opp = state.opportunities[0];
  assert.equal(opp.contact_id, contact.id);
  assert.equal(opp.owner_id, 'a-ventas');
  assert.equal(opp.status, 'open');
  assert.equal(state.pipelines[0].company_id, 'co-a');
  assert.equal(state.stages[0].name, 'Novo Lead');
  assert.equal(routing.contact_opportunity.opportunity_created, true);
});

test('second message updates the same opportunity, never duplicates', async () => {
  const {state, queryFn, addChat} = fakeDb();
  const {conv} = addChat('co-a', 'Cliente', '59811111111');
  await routeInboundByArea({companyId: 'co-a', conversationId: conv.id,
    text: 'quiero comprar, precio?'}, queryFn);
  const first = state.opportunities[0];
  const firstUpdated = first.updated_at;
  await routeInboundByArea({companyId: 'co-a', conversationId: conv.id,
    text: 'sigo interesado en comprar'}, queryFn);
  assert.equal(state.opportunities.length, 1);
  assert.equal(state.opportunities[0].id, first.id);
  assert.ok(state.opportunities[0].updated_at >= firstUpdated);
  assert.equal(state.pipelines.length, 1);
});

test('responsible change reflects in contact and opportunity; companies never mix', async () => {
  const {state, queryFn, addChat} = fakeDb();
  const a = addChat('co-a', 'Cliente A', '59811111111');
  await routeInboundByArea({companyId: 'co-a', conversationId: a.conv.id,
    text: 'quiero comprar'}, queryFn);
  // Manual reassignment to Soporte: routing must not override it, but the
  // modules must follow the new responsible.
  a.conv.assignee_id = 'a-soporte';
  a.conv.assignment_area = 'Soporte';
  a.conv.assignment_manual = true;
  a.conv.assignment_source = 'manual';
  await routeInboundByArea({companyId: 'co-a', conversationId: a.conv.id,
    text: 'gracias'}, queryFn);
  assert.equal(a.contact.owner_id, 'a-soporte');
  assert.equal(state.opportunities[0].owner_id, 'a-soporte');
  assert.equal(a.contact.custom_fields.assignment_area, 'Soporte');

  const b = addChat('co-b', 'Cliente B', '59822222222');
  b.contact.owner_id = null;
  await routeInboundByArea({companyId: 'co-b', conversationId: b.conv.id,
    text: 'quiero comprar'}, queryFn);
  assert.equal(b.conv.assignee_id, 'b-ventas');
  assert.equal(state.pipelines.filter(p => p.company_id === 'co-b').length, 1);
  assert.equal(state.opportunities.filter(o => o.company_id === 'co-b').length, 1);
  assert.equal(state.opportunities.filter(o => o.company_id === 'co-a').length, 1);
  // Wrong-company sync is a no-op.
  const cross = await syncContactOpportunity(
    {companyId: 'co-b', conversationId: a.conv.id}, queryFn);
  assert.equal(cross, null);
});

test('modules refresh live and APIs expose responsible/area/activity', () => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(main, /crm-contact-opportunity-updated/);
  assert.ok(main.includes("useData('/contacts?search='+encodeURIComponent(debouncedSearch),error,20000,true)"));
  assert.match(main, /useData\('\/opportunities',error,20000,true\)/);
  assert.match(main, /assignee_name\|\|c\.owner_name/);
  assert.match(index, /activity\.last_message_at/);
  assert.match(index, /ORDER BY COALESCE\(activity\.last_message_at/);
  assert.match(index, /assignee\.name AS assignee_name/);
  assert.match(index, /syncContactOpportunitySafe\(\{companyId:req\.user\.company_id,conversationId:req\.params\.id\}/);
});
