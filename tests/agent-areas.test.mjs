import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyConversation, chooseAreaAgent, chooseFallbackResponsible,
  extractBotNamedArea, extractRejectedBotArea, routeConversationByArea,
  validateAgentAreaConfig, saveAgentAreaConfig, DEFAULT_AREA_RULES,
  buildRoutingAgents, readRoutingAgents, registerAgentAreaRoutes
} from '../server/agent-areas.js';
import {syncRoutingAgentsToKnj} from '../server/knj-routing-sync.js';
import {normalizeKnjproWebhook} from '../server/knjpro.js';

test('classifier: confident keyword area, accents ignored', () => {
  const d = classifyConversation({
    text: 'Hola, ¿cuál es el precio? Quiero comprar',
    rules: DEFAULT_AREA_RULES});
  assert.equal(d.area, 'Ventas');
  assert.ok(d.confidence >= 0.65, String(d.confidence));
  assert.ok(d.matched.length >= 2);
});

test('classifier: vague or tied text stays below threshold', () => {
  const vague = classifyConversation({text: 'hola, buenas', rules: DEFAULT_AREA_RULES});
  assert.equal(vague, null);
  const tied = classifyConversation({text: 'precio y factura', rules: DEFAULT_AREA_RULES});
  assert.ok(tied.confidence < 0.65, String(tied.confidence));
});

test('classifier: bot signal can decide, keywords can confirm it', () => {
  const signalOnly = classifyConversation({text: 'ok', rules: DEFAULT_AREA_RULES,
    signal: {area: 'Soporte', confidence: 0.9}});
  assert.equal(signalOnly.area, 'Soporte');
  assert.equal(signalOnly.source, 'bot');
  const both = classifyConversation({text: 'no funciona el pago',
    rules: DEFAULT_AREA_RULES, signal: {area: 'Soporte', confidence: 95}});
  assert.equal(both.area, 'Soporte');
  assert.ok(both.confidence >= 0.95);
});

test('choose agent: primary before secondary, least loaded wins', () => {
  const agents = [
    {id: 'a1', name: 'Ana', role: 'agent', agent_area: 'Ventas',
     agent_secondary_areas: ['Soporte'], open_conversations: 0},
    {id: 'a2', name: 'Beto', role: 'agent', agent_area: 'Soporte',
     agent_secondary_areas: [], open_conversations: 9},
    {id: 'a3', name: 'Ceci', role: 'agent', agent_area: 'Soporte',
     agent_secondary_areas: [], open_conversations: 2},
    {id: 'm1', name: 'Boss', role: 'manager', agent_area: 'Soporte',
     open_conversations: 0}
  ];
  assert.equal(chooseAreaAgent(agents, 'Soporte').id, 'a3');
  assert.equal(chooseAreaAgent(agents, 'Cobranzas'), null);
});

// Minimal in-memory DB honouring the company filters in the real SQL.
function fakeDb() {
  const state = {
    settings: {
      'co-a': {enabled: true, min_confidence: 0.65},
      'co-b': {enabled: true, min_confidence: 0.65}
    },
    rules: {'co-a': DEFAULT_AREA_RULES, 'co-b': DEFAULT_AREA_RULES},
    users: [
      {id: 'a-ventas', company_id: 'co-a', name: 'Ana Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []},
      {id: 'a-soporte', company_id: 'co-a', name: 'Santi Soporte', role: 'agent',
       is_active: true, agent_area: 'Soporte', agent_secondary_areas: ['Ventas']},
      {id: 'b-ventas', company_id: 'co-b', name: 'Beto Ventas', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []}
    ],
    conversations: new Map(),
    events: [],
    ruleInserts: []
  };
  const queryFn = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('crm_agent_area_settings') && s.startsWith('SELECT')) {
      const row = state.settings[params[0]];
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.includes('FROM conversations WHERE id=$1 AND company_id=$2')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      return {rowCount: conv ? 1 : 0, rows: conv ? [{...conv}] : []};
    }
    if (s.includes('latest_body')) {
      const rows = [...state.conversations.entries()]
        .filter(([key, c]) => key.startsWith(params[0] + ':') &&
          !c.assignment_manual &&
          ((!c.assignee_id &&
            [null, undefined, 'general_queue', 'area_unassigned'].includes(c.assignment_source)) ||
           c.assignment_source === 'area_fallback'))
        .map(([, c]) => ({id: c.id, assignment_area: c.assignment_area,
          assignment_confidence: c.assignment_confidence,
          latest_body: c.latest_body || '',
          latest_bot_body: c.latest_bot_body || ''}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes("direction='inbound'")) return {rowCount: 0, rows: []};
    if (s.includes('crm_agent_area_rules') && s.includes('SELECT')) {
      return {rowCount: state.rules[params[0]].length,
        rows: state.rules[params[0]]};
    }
    if (s.includes('FROM users u')) {
      const rows = state.users
        .filter(u => u.company_id === params[0] && u.is_active !== false &&
          ['agent', 'owner', 'manager'].includes(u.role))
        .map(u => ({...u, open_conversations:
          [...state.conversations.entries()]
            .filter(([key, c]) => key.startsWith(params[0] + ':') &&
              c.assignee_id === u.id).length}));
      return {rowCount: rows.length, rows};
    }
    if (s.startsWith('UPDATE conversations')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      if (!conv || conv.assignment_manual) return {rowCount: 0, rows: []};
      if (s.includes('assignment_source=$4')) {
        conv.assignee_id = null; conv.assignment_area = params[2];
        conv.assignment_source = params[3];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      } else if (s.includes("assignment_source='general_queue'")) {
        conv.assignee_id = null; conv.assignment_area = null;
        conv.assignment_source = 'general_queue';
        conv.assignment_reason = params[2];
        conv.assignment_confidence = params[3];
      } else if (s.includes("assignment_source='area_unassigned'")) {
        if (params[4]) conv.assignee_id = null;
        conv.assignment_area = params[2];
        conv.assignment_source = 'area_unassigned';
        conv.assignment_reason = params[3];
        conv.assignment_confidence = params[5];
      } else if (s.includes('assignment_source=$7')) {
        conv.assignee_id = params[2]; conv.assignment_area = params[3];
        conv.assignment_source = params[6];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      }
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE contacts')) return {rowCount: 1, rows: []};
    if (s.includes('crm_assignment_events')) {
      state.events.push(params);
      return {rowCount: 1, rows: []};
    }
    if (s.includes('INSERT INTO public.crm_agent_area_settings')) {
      state.settings[params[0]] = {enabled: params[1], min_confidence: params[2]};
      return {rowCount: 1, rows: []};
    }
    if (s.includes('DELETE FROM public.crm_agent_area_rules')) {
      const keep = new Set((params[1] || []).map(k => String(k)));
      const keyOf = name => String(name).normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      state.rules[params[0]] = (state.rules[params[0]] || [])
        .filter(r => keep.has(keyOf(r.area)));
      return {rowCount: 1, rows: []};
    }
    if (s.includes('INSERT INTO public.crm_agent_area_rules')) {
      state.ruleInserts.push(params);
      const rules = state.rules[params[0]];
      const existing = rules?.find(r => r.area === params[2]);
      if (rules && !existing) {
        rules.push({area: params[2], keywords: params[3],
          enabled: params[4] !== false, priority: params[5] ?? 10});
      } else if (existing && params.length > 4) {
        existing.keywords = params[3];
        existing.enabled = params[4] !== false;
        existing.priority = params[5] ?? existing.priority;
      }
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE users SET agent_area')) {
      const user = state.users.find(u => u.id === params[0] &&
        u.company_id === params[1] && u.role === 'agent');
      if (user) {
        user.agent_area = params[2];
        user.agent_secondary_areas = params[3];
      }
      return {rowCount: user ? 1 : 0, rows: []};
    }
    if (s.includes("role='agent'") && s.includes('FROM users')) {
      const rows = state.users.filter(u => u.company_id === params[0] &&
        u.role === 'agent');
      return {rowCount: rows.length, rows};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 90));
  };
  return {state, queryFn};
}

const conv = (state, company, id, extra = {}) => {
  const row = {id, contact_id: 'c-' + id, assignee_id: null,
    assignment_area: null, assignment_source: null, assignment_manual: false,
    ...extra};
  state.conversations.set(company + ':' + id, row);
  return row;
};

test('routing assigns the area agent of the same company only', async () => {
  const {state, queryFn} = fakeDb();
  const a = conv(state, 'co-a', 'conv-a');
  const b = conv(state, 'co-b', 'conv-b');
  const ra = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-a',
     text: 'quiero el precio para comprar'}, queryFn);
  const rb = await routeConversationByArea(
    {companyId: 'co-b', conversationId: 'conv-b',
     text: 'quiero el precio para comprar'}, queryFn);
  assert.equal(ra.agent_id, 'a-ventas');
  assert.equal(a.assignee_id, 'a-ventas');
  assert.equal(a.assignment_area, 'Ventas');
  assert.equal(rb.agent_id, 'b-ventas');
  assert.equal(b.assignee_id, 'b-ventas');
  assert.ok(state.events.length >= 2, 'assignment events recorded');
});

test('low confidence goes to general queue, never random', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-q',
    {assignee_id: 'a-soporte', assignment_source: 'round_robin'});
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-q', text: 'hola buenas'}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(c.assignee_id, null);
  assert.equal(c.assignment_source, 'general_queue');
});

test('manual assignment always wins over automatic routing', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-m',
    {assignee_id: 'a-soporte', assignment_source: 'manual',
     assignment_manual: true});
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-m',
     text: 'precio comprar catalogo'}, queryFn);
  assert.equal(r.reason, 'manual');
  assert.equal(c.assignee_id, 'a-soporte');
});

test('confident area without agent assigns fallback, never queue', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-n');
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-n',
     text: 'tengo una factura vencida, quiero pagar la deuda'}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.fallback, true);
  assert.ok(c.assignee_id, 'responsible assigned despite no Cobranzas agent');
  assert.equal(c.assignment_area, 'Cobranzas');
  assert.equal(c.assignment_source, 'area_fallback');
  assert.match(c.assignment_reason, /sin agente del área, asignado a .+ por disponibilidad/);
});

test('missing SQL degrades to a no-op', async () => {
  const queryFn = async () => {
    throw Object.assign(new Error('relation does not exist'), {code: '42P01'});
  };
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'x', text: 'precio'}, queryFn);
  assert.deepEqual(r, {routed: false, reason: 'sql_pending'});
});

test('config save cannot stamp areas on another company agent', async () => {
  const {state, queryFn} = fakeDb();
  const config = validateAgentAreaConfig({enabled: true, min_confidence: 0.65,
    rules: DEFAULT_AREA_RULES,
    agents: [{id: 'b-ventas', area: 'Cobranzas', secondary_areas: []},
             {id: 'a-ventas', area: 'Ventas', secondary_areas: 'Soporte'}]});
  assert.equal(config.error, undefined);
  await saveAgentAreaConfig('co-a', config, queryFn);
  assert.equal(state.users.find(u => u.id === 'b-ventas').agent_area, 'Ventas');
  assert.deepEqual(
    state.users.find(u => u.id === 'a-ventas').agent_secondary_areas,
    ['Soporte']);
});

test('KNJ webhook routing signal is normalized', () => {
  const event = normalizeKnjproWebhook({
    event: 'message.received', instance_id: 3,
    message: {id: 'm1', from: '59894920949', body: 'hola',
      routing: {area: 'Soporte', confidence: 0.91}}});
  assert.deepEqual(event.routing, {area: 'Soporte', confidence: 0.91});
});

test('agent areas must match a registered company area, normalized', () => {
  const ok = validateAgentAreaConfig({enabled: true, min_confidence: 0.65,
    rules: [{area: 'Ventas', keywords: ['precio']},
            {area: 'Soporte Técnico', keywords: ['error']}],
    agents: [{id: 'a1', area: ' ventas ', secondary_areas: ['soporte tecnico', 'VENTAS']},
             {id: 'a2', area: '', secondary_areas: []}]});
  assert.equal(ok.error, undefined);
  assert.equal(ok.agents[0].area, 'Ventas');
  assert.deepEqual(ok.agents[0].secondary_areas, ['Soporte Técnico']);
  assert.equal(ok.agents[1].area, null);
  const badPrimary = validateAgentAreaConfig({rules: DEFAULT_AREA_RULES,
    agents: [{id: 'a1', area: 'Venta', secondary_areas: []}]});
  assert.match(badPrimary.error, /not registered/);
  const badSecondary = validateAgentAreaConfig({rules: DEFAULT_AREA_RULES,
    agents: [{id: 'a1', area: 'Ventas', secondary_areas: ['Otra']}]});
  assert.match(badSecondary.error, /not registered/);
  const noRules = validateAgentAreaConfig({rules: [],
    agents: [{id: 'a1', area: 'Ventas', secondary_areas: []}]});
  assert.match(noRules.error, /not registered/);
});


test('TV signal: area created on the agent in Zarko assigns; truly uncreated queues', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = DEFAULT_AREA_RULES.filter(r => r.area !== 'Electrónicos')
    .map(r => ({...r}));
  // No agent and no rule for Electrónicos: never created, queue+reason.
  const c0 = conv(state, 'co-a', 'conv-tv-none');
  const r0 = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-tv-none', text: 'Quiero una TV',
     signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r0.routed, false);
  assert.equal(c0.assignee_id, null);
  assert.equal(state.ruleInserts.length, 0, 'bot routing never inserts an area');
  // Area created in Zarko loaded on the agent (Barão case): assigns
  // even without a rule row in Configurar áreas.
  state.users.push({id: 'a-electronicos', company_id: 'co-a', name: 'Elena Electrónicos',
    role: 'agent', is_active: true, agent_area: 'Electrónicos', agent_secondary_areas: []});
  const c = conv(state, 'co-a', 'conv-tv');
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-tv', text: 'Quiero consultar por una TV',
     signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.area, 'Electrónicos');
  assert.equal(c.assignee_id, 'a-electronicos');
});

test('threshold is exactly >=65% even if DB/client tried another value', async () => {
  const {state, queryFn} = fakeDb();
  state.settings['co-a'].min_confidence = 0.95;
  assert.equal(validateAgentAreaConfig({enabled: true, min_confidence: 0.6,
    rules: DEFAULT_AREA_RULES, agents: []}).min_confidence, 0.65);
  const low = conv(state, 'co-a', 'conv-64');
  const rl = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-64', text: 'consulta',
    signal: {area: 'Electrónicos', confidence: 0.64}}, queryFn);
  assert.equal(rl.reason, 'general_queue');
  assert.equal(low.assignee_id, null);
  assert.match(low.assignment_reason, /64% < 65%/);
  state.users.push({id: 'a-electronicos', company_id: 'co-a',
    name: 'Elena Electrónicos', role: 'agent', is_active: true,
    agent_area: 'Electrónicos', agent_secondary_areas: []});
  const exact = conv(state, 'co-a', 'conv-65');
  const re = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-65', text: 'consulta',
    signal: {area: 'Electrónicos', confidence: 0.65}}, queryFn);
  assert.equal(re.routed, true);
  assert.equal(exact.assignee_id, 'a-electronicos');
});

test('reproduction: 92% calculated but disabled/no agent records why, save assigns queued', async () => {
  const {state, queryFn} = fakeDb();
  state.settings['co-a'].enabled = false;
  state.users.push({id: 'a-electronicos', company_id: 'co-a',
    name: 'Elena Electrónicos', role: 'agent', is_active: true,
    agent_area: null, agent_secondary_areas: []});
  const c = conv(state, 'co-a', 'conv-tv-disabled',
    {latest_body: 'Quiero consultar por una TV'});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-tv-disabled', text: c.latest_body,
    signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r.reason, 'disabled');
  assert.equal(c.assignee_id, null);
  assert.equal(c.assignment_area, 'Electrónicos');
  assert.equal(c.assignment_confidence, 0.92);
  assert.match(c.assignment_reason, /asignación automática desactivada/);

  const config = validateAgentAreaConfig({enabled: true, min_confidence: 0.85,
    rules: DEFAULT_AREA_RULES,
    agents: [{id: 'a-electronicos', area: 'Electrónicos', secondary_areas: []}]});
  const saved = await saveAgentAreaConfig('co-a', config, queryFn);
  assert.equal(saved.min_confidence, 0.65);
  assert.equal(saved.routing.assigned, 1);
  assert.equal(c.assignee_id, 'a-electronicos');
  assert.equal(c.assignment_source, 'area');
});

test('92% with no area agent assigns fallback with visible reason', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-tv-no-agent');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-tv-no-agent', text: 'una TV',
    signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.fallback, true);
  assert.ok(c.assignee_id);
  assert.equal(c.assignment_source, 'area_fallback');
  assert.equal(c.assignment_confidence, 0.92);
  assert.match(c.assignment_reason,
    /Electrónicos 92% · sin agente del área, asignado a .+ por disponibilidad/);
});

test('Ventas 86% without Ventas agent: least-loaded agent, badge reason', async () => {
  const {state, queryFn} = fakeDb();
  state.users.find(u => u.id === 'a-ventas').agent_area = 'Soporte';
  state.users.find(u => u.id === 'a-soporte').agent_secondary_areas = [];
  conv(state, 'co-a', 'busy-1', {assignee_id: 'a-ventas', assignment_source: 'area'});
  conv(state, 'co-a', 'busy-2', {assignee_id: 'a-ventas', assignment_source: 'area'});
  const c = conv(state, 'co-a', 'conv-ventas-86');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-ventas-86', text: 'quiero comprar',
    signal: {area: 'Ventas', confidence: 0.86}}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.fallback, true);
  assert.equal(c.assignee_id, 'a-soporte', 'least open conversations wins');
  assert.equal(c.assignment_area, 'Ventas');
  assert.equal(c.assignment_source, 'area_fallback');
  assert.equal(c.assignment_reason,
    'Ventas 86% · sin agente del área, asignado a Santi Soporte por disponibilidad');
  assert.ok(state.events.some(e => e[4] === 'area_fallback' &&
    /Ventas 86%/.test(e[5])), 'event carries the same reason');
});

test('no agents at all: owner of the company takes >=65%, never other company', async () => {
  const {state, queryFn} = fakeDb();
  state.users = state.users.filter(u => u.company_id !== 'co-a');
  state.users.push(
    {id: 'a-manager', company_id: 'co-a', name: 'Marta Manager', role: 'manager',
     is_active: true, agent_area: null, agent_secondary_areas: []},
    {id: 'a-owner', company_id: 'co-a', name: 'Olga Owner', role: 'owner',
     is_active: true, agent_area: null, agent_secondary_areas: []});
  const c = conv(state, 'co-a', 'conv-owner');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-owner', text: 'precio para comprar',
    signal: {area: 'Ventas', confidence: 0.86}}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(c.assignee_id, 'a-owner');
  assert.match(c.assignment_reason, /asignado a Olga Owner por disponibilidad/);
  assert.equal(chooseFallbackResponsible([
    {id: 'x', name: 'X', role: 'agent', is_active: true, open_conversations: 3},
    {id: 'y', name: 'Y', role: 'agent', is_active: true, open_conversations: 1},
    {id: 'z', name: 'Z', role: 'owner', is_active: true, open_conversations: 0}
  ]).id, 'y');
});

test('bot reply naming uncreated Bazar: rejected, reevaluates valid Ventas, never creates Bazar', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = DEFAULT_AREA_RULES.map(r => ({...r}));
  const c = conv(state, 'co-a', 'conv-bazar');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-bazar', text: 'quiero comprar, ¿precio?',
    botText: '¡Perfecto! Te derivo al sector de Bazar para ayudarte.'}, queryFn);
  assert.equal(r.routed, true, 'valid area re-evaluation still assigns');
  assert.equal(r.area, 'Ventas', 'badge area is the valid area, not Bazar');
  assert.equal(r.rejected_area, 'Bazar');
  assert.equal(c.assignment_area, 'Ventas');
  assert.equal(c.assignee_id, 'a-ventas');
  assert.match(c.assignment_reason, /área no registrada\/inactiva: Bazar \(ignorada\)/);
  assert.equal(state.ruleInserts.length, 0);
  assert.ok(!state.rules['co-a'].some(rule => rule.area === 'Bazar'),
    'Bazar was not created automatically');
});

test('Barão cosméticos: bot transfer to uncreated area queues with visible reason', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [
    {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar']},
    {area: 'Electrónicos', enabled: true, priority: 20, keywords: ['tv']}];
  const c = conv(state, 'co-a', 'conv-cosmeticos');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-cosmeticos', text: 'ola, tudo bem?',
    botText: 'Vou te transferir para o setor de cosméticos.',
    signal: {area: 'cosméticos', confidence: 0.95}}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(r.reason, 'general_queue');
  assert.equal(r.rejected_area, 'cosméticos');
  assert.equal(c.assignee_id, null);
  assert.equal(c.assignment_area, null);
  assert.equal(c.assignment_source, 'general_queue');
  assert.equal(c.assignment_reason,
    'área no registrada/inactiva: cosméticos · cola general');
  assert.equal(state.ruleInserts.length, 0, 'cosméticos never created');
  assert.ok(state.events.some(e => /cosméticos/.test(e[5])),
    'rejected attempt recorded in assignment events');
  assert.equal(extractBotNamedArea('Te derivo al sector de cosméticos.',
    state.rules['co-a']), null);
  assert.equal(extractRejectedBotArea('Te derivo al sector de cosméticos.',
    state.rules['co-a']), 'cosméticos');
});

test('inactive area: bot signal and bot reply are rejected, never reactivated', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [
    {area: 'Electrónicos', enabled: false, priority: 20, keywords: ['tv']},
    {area: 'Ventas', enabled: true, priority: 10, keywords: ['precio', 'comprar']}];
  state.users.push({id: 'a-electronicos', company_id: 'co-a',
    name: 'Elena Electrónicos', role: 'agent', is_active: true,
    agent_area: 'Electrónicos', agent_secondary_areas: []});
  const c = conv(state, 'co-a', 'conv-inactive');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-inactive', text: 'consulta',
    botText: 'Te derivo al sector de Electrónicos.',
    signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(c.assignee_id, null);
  assert.match(c.assignment_reason,
    /área no registrada\/inactiva: Electrónicos · cola general/);
  assert.equal(state.rules['co-a'][0].enabled, false, 'stays inactive');
  assert.equal(state.ruleInserts.length, 0);
  const d = classifyConversation({text: 'una tv', rules: state.rules['co-a']});
  assert.equal(d, null,
    'keywords of an inactive area never classify/assign');
});

test('companies never mix area lists: Bazar only where created+active', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [{area: 'Ventas', enabled: true, priority: 10,
    keywords: ['precio', 'comprar']}];
  state.rules['co-b'] = [{area: 'Bazar', enabled: true, priority: 10,
    keywords: ['bazar']}];
  state.users.push({id: 'b-bazar', company_id: 'co-b', name: 'Beto Bazar',
    role: 'agent', is_active: true, agent_area: 'Bazar',
    agent_secondary_areas: []});
  const a = conv(state, 'co-a', 'conv-a-bazar');
  const ra = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-a-bazar', text: 'hola',
    botText: 'Te derivo al sector de Bazar.',
    signal: {area: 'Bazar', confidence: 0.9}}, queryFn);
  assert.equal(ra.routed, false, 'co-a has no Bazar: rejected there');
  assert.equal(a.assignee_id, null);
  assert.match(a.assignment_reason, /área no registrada\/inactiva: Bazar/);
  const b = conv(state, 'co-b', 'conv-b-bazar');
  const rb = await routeConversationByArea({companyId: 'co-b',
    conversationId: 'conv-b-bazar', text: 'hola',
    botText: 'Te derivo al sector de Bazar.',
    signal: {area: 'Bazar', confidence: 0.9}}, queryFn);
  assert.equal(rb.routed, true, 'co-b created+active Bazar assigns');
  assert.equal(b.assignee_id, 'b-bazar');
  assert.equal(state.ruleInserts.length, 0);
});

test('bot-named registered areas mandate generally: Bazar, Juguetería, Perfumería', async () => {
  const cases = [
    ['Bazar', 'Te derivo al sector bazar.'],
    ['Juguetería', 'Te paso con el área de Juguetería para ayudarte.'],
    ['Perfumería', 'Un responsable de Perfumería te va a atender.']
  ];
  for (const [area, botText] of cases) {
    const {state, queryFn} = fakeDb();
    state.rules['co-a'] = [...DEFAULT_AREA_RULES,
      {area, enabled: true, priority: 10, keywords: [area.toLowerCase()]}];
    state.users.push({id: 'a-area', company_id: 'co-a', name: 'Agente ' + area,
      role: 'agent', is_active: true, agent_area: area, agent_secondary_areas: []});
    const c = conv(state, 'co-a', 'conv-' + area);
    const r = await routeConversationByArea({companyId: 'co-a',
      conversationId: 'conv-' + area,
      text: 'quiero comprar, pasame el precio y el catálogo',
      botText}, queryFn);
    assert.equal(r.area, area, botText);
    assert.equal(c.assignment_area, area);
    assert.equal(c.assignee_id, 'a-area', 'goes to the ' + area + ' agent');
    assert.equal(c.assignment_source, 'area');
    assert.ok(r.confidence >= 0.65);
  }
  assert.equal(extractBotNamedArea('Te derivo al sector de Librería.', []), null,
    'unregistered sector is never a valid target');
  assert.equal(extractRejectedBotArea('Te derivo al sector de Librería.', []),
    'Librería');
  assert.equal(extractBotNamedArea('Gracias por escribirnos.', DEFAULT_AREA_RULES), null);
  const d = classifyConversation({text: 'quiero comprar precio',
    rules: DEFAULT_AREA_RULES, signal: {area: 'Bazar', confidence: 0.86}});
  assert.equal(d.area, 'Ventas',
    'unregistered bot signal is ignored and valid keywords re-evaluate');
  assert.equal(d.rejected_area, 'Bazar');
  assert.ok(d.confidence >= 0.65);
  const registered = classifyConversation({text: 'quiero comprar precio',
    rules: [...DEFAULT_AREA_RULES,
      {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar']}],
    signal: {area: 'Bazar', confidence: 0.86}});
  assert.equal(registered.area, 'Bazar',
    'active created area signal mandates over keywords');
  assert.equal(registered.confidence, 0.86);
});

test('saving areas reassigns existing queue and fallback to the loaded agent', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [...DEFAULT_AREA_RULES,
    {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar']}];
  // The reported chat: queued Ventas 86% although the bot said Bazar.
  const queued = conv(state, 'co-a', 'conv-queued-bazar', {
    assignment_area: 'Ventas', assignment_source: 'area_unassigned',
    assignment_confidence: 0.86, latest_body: 'quiero comprar',
    latest_bot_body: 'Te derivo al sector de Bazar.'});
  const fallback = conv(state, 'co-a', 'conv-fallback-ventas', {
    assignee_id: 'a-soporte', assignment_area: 'Ventas',
    assignment_source: 'area_fallback', assignment_confidence: 0.86,
    latest_body: 'quiero comprar'});
  const config = validateAgentAreaConfig({enabled: true,
    rules: state.rules['co-a'],
    agents: [{id: 'a-ventas', area: 'Bazar', secondary_areas: []},
             {id: 'a-soporte', area: 'Ventas', secondary_areas: []}]});
  assert.equal(config.error, undefined);
  const saved = await saveAgentAreaConfig('co-a', config, queryFn);
  assert.ok(saved.routing.assigned >= 2);
  assert.equal(queued.assignment_area, 'Bazar', 'bot sector repaired on save');
  assert.equal(queued.assignee_id, 'a-ventas', 'loaded Bazar agent takes the queue');
  assert.equal(queued.assignment_source, 'area');
  assert.equal(fallback.assignee_id, 'a-soporte', 'loaded Ventas agent takes fallback');
  assert.equal(fallback.assignment_source, 'area');
});

test('manual assignment wins even when the bot names another sector', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-manual-bazar',
    {assignee_id: 'a-soporte', assignment_source: 'manual',
     assignment_manual: true, assignment_area: 'Soporte'});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-manual-bazar', text: 'quiero comprar',
    botText: 'Te derivo al sector de Bazar.'}, queryFn);
  assert.equal(r.reason, 'manual');
  assert.equal(c.assignee_id, 'a-soporte');
  assert.equal(c.assignment_area, 'Soporte');
});

test('routing_agents sync: only active created areas with real responsible', async () => {
  const rules = [
    {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar']},
    {area: 'Electrónicos', enabled: true, priority: 20, keywords: ['tv']},
    {area: 'Cosméticos', enabled: false, priority: 10, keywords: ['crema']},
    {area: 'Sin Agente', enabled: true, priority: 5, keywords: ['x']}];
  const agents = [
    {id: 'a1', name: 'Ana Pérez', role: 'agent', is_active: true,
     agent_area: 'Bazar', agent_secondary_areas: ['Electrónicos']},
    {id: 'a2', name: 'Elena Ríos', role: 'agent', is_active: true,
     agent_area: 'Electrónicos', agent_secondary_areas: []},
    {id: 'a3', name: 'Ceci', role: 'agent', is_active: true,
     agent_area: 'Cosméticos', agent_secondary_areas: []}];
  assert.deepEqual(buildRoutingAgents(rules, agents), [
    {area: 'Bazar', agent_name: 'Ana Pérez', agent_id: 'a1'},
    {area: 'Electrónicos', agent_name: 'Elena Ríos', agent_id: 'a2'}],
    'inactive Cosméticos and agent-less area are not informed to the bot');
  // Deleting Bazar (rule gone) removes it from the directory.
  assert.deepEqual(buildRoutingAgents(rules.slice(1), agents), [
    {area: 'Electrónicos', agent_name: 'Elena Ríos', agent_id: 'a2'}]);

  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = rules.map(r => ({...r}));
  state.users = agents.map(a => ({...a, company_id: 'co-a'}));
  assert.deepEqual((await readRoutingAgents('co-a', queryFn)).map(r => r.area),
    ['Bazar', 'Electrónicos']);
  const calls = [];
  const synced = await syncRoutingAgentsToKnj('co-a', queryFn, {
    token: 't'.repeat(64), botId: '4', enabled: true,
    createClient: () => ({updateSettings: async (botId, patch) => {
      calls.push([botId, patch]); return {data: {}}; }})});
  assert.equal(synced.status, 'synced');
  assert.deepEqual(calls, [['4', {conversation_settings: {
    routing_areas: ['Bazar', 'Electrónicos', 'Sin Agente'],
    routing_agents: [
      {area: 'Bazar', agent_name: 'Ana Pérez', agent_id: 'a1'},
      {area: 'Electrónicos', agent_name: 'Elena Ríos', agent_id: 'a2'}]}}]],
    'routing_areas lists every active created area, even without agent');
  assert.deepEqual(synced.routing_areas, ['Bazar', 'Electrónicos', 'Sin Agente']);
  const notConfigured = await syncRoutingAgentsToKnj('co-a', queryFn, {
    companyConfig: async () => null});
  assert.equal(notConfigured.status, 'not_configured');
  assert.deepEqual(notConfigured.areas, ['Bazar', 'Electrónicos', 'Sin Agente']);
});

test('saving Configurar áreas syncs active areas to KNJ and reports it', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = DEFAULT_AREA_RULES.map(r => ({...r}));
  const routes = {}, app = {};
  for (const m of ['get', 'put']) app[m] = (path, ...h) => { routes[m + ' ' + path] = h; };
  const syncCalls = [];
  registerAgentAreaRoutes(app, {
    auth: (req, res, next) => next(),
    manager: (req, res, next) => next(),
    query: queryFn,
    asyncRoute: fn => fn,
    syncRoutingAgents: async companyId => {
      syncCalls.push(companyId);
      return {status: 'synced', areas: ['Ventas']};
    }});
  const req = {user: {id: 'owner-1', role: 'owner', company_id: 'co-a'},
    body: {enabled: true, rules: DEFAULT_AREA_RULES,
      agents: [{id: 'a-ventas', area: 'Ventas', secondary_areas: []}]}};
  let body = null;
  const res = {status() { return this; }, json(b) { body = b; return this; }};
  const handlers = routes['put /api/agent-areas'];
  await handlers[handlers.length - 1](req, res);
  assert.deepEqual(syncCalls, ['co-a']);
  assert.deepEqual(body.knj_routing_sync, {status: 'synced', areas: ['Ventas']});
});

test('Barão vs Zarko CRM: each bot only receives its own company areas', async () => {
  const {state, queryFn} = fakeDb();
  // Areas created in Zarko (the CRM) under each company: Barão has
  // Bazar/Electrónicos (+ Cosméticos inactive, never created active);
  // the Zarko CRM company has Ventas/Soporte. Lists must never mix.
  state.rules['barao'] = [
    {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar']},
    {area: 'Electrónicos', enabled: true, priority: 20, keywords: ['tv']},
    {area: 'Cosméticos', enabled: false, priority: 10, keywords: ['crema']}];
  state.rules['zarko-crm'] = [
    {area: 'Ventas', enabled: true, priority: 10, keywords: ['precio']},
    {area: 'Soporte', enabled: true, priority: 10, keywords: ['error']}];
  state.users = [
    {id: 'barao-ana', company_id: 'barao', name: 'Ana Barão', role: 'agent',
     is_active: true, agent_area: 'Bazar', agent_secondary_areas: ['Electrónicos']},
    {id: 'zarko-victor', company_id: 'zarko-crm', name: 'Víctor Zarko',
     role: 'agent', is_active: true, agent_area: 'Ventas',
     agent_secondary_areas: ['Soporte']}];
  const calls = [];
  const createClient = () => ({updateSettings: async (botId, patch) => {
    calls.push([botId, patch]); return {data: {}}; }});
  const barao = await syncRoutingAgentsToKnj('barao', queryFn,
    {token: 't'.repeat(64), botId: '4', enabled: true, createClient});
  const zarko = await syncRoutingAgentsToKnj('zarko-crm', queryFn,
    {token: 't'.repeat(64), botId: '3', enabled: true, createClient});
  assert.equal(barao.status, 'synced');
  assert.deepEqual(barao.routing_areas, ['Bazar', 'Electrónicos'],
    'Barão bot receives only areas created for Barão in Zarko');
  assert.deepEqual(zarko.routing_areas, ['Ventas', 'Soporte']);
  assert.deepEqual(calls, [
    ['4', {conversation_settings: {
      routing_areas: ['Bazar', 'Electrónicos'],
      routing_agents: [
        {area: 'Bazar', agent_name: 'Ana Barão', agent_id: 'barao-ana'},
        {area: 'Electrónicos', agent_name: 'Ana Barão', agent_id: 'barao-ana'}]}}],
    ['3', {conversation_settings: {
      routing_areas: ['Ventas', 'Soporte'],
      routing_agents: [
        {area: 'Ventas', agent_name: 'Víctor Zarko', agent_id: 'zarko-victor'},
        {area: 'Soporte', agent_name: 'Víctor Zarko', agent_id: 'zarko-victor'}]}}]]);
  assert.ok(!JSON.stringify(calls[0]).includes('Ventas'),
    'Zarko CRM areas never reach Barão bot');
  assert.ok(!JSON.stringify(calls[0]).toLowerCase().includes('cosm'),
    'inactive/uncreated cosméticos never reaches Barão bot');
  assert.ok(!JSON.stringify(calls[1]).includes('Bazar'),
    'Barão areas never reach Zarko CRM bot');
});

test('Barão regression: areas loaded on agents (no rule rows) assign again', async () => {
  const {state, queryFn} = fakeDb();
  // Areas created in Zarko on the agents themselves; no rule rows saved.
  state.rules['co-a'] = [];
  state.users = [
    {id: 'barao-bazar', company_id: 'co-a', name: 'Ana Bazar', role: 'agent',
     is_active: true, agent_area: 'Bazar', agent_secondary_areas: []},
    {id: 'barao-elec', company_id: 'co-a', name: 'Eva Electrónicos',
     role: 'agent', is_active: true, agent_area: 'Electrónicos',
     agent_secondary_areas: []}];
  const c1 = conv(state, 'co-a', 'conv-bazar');
  const r1 = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-bazar',
     text: 'quiero consultar por bazar',
     signal: {area: 'Bazar', confidence: 0.95}}, queryFn);
  assert.equal(r1.routed, true);
  assert.equal(r1.agent_id, 'barao-bazar');
  assert.equal(c1.assignee_id, 'barao-bazar');
  assert.equal(c1.assignment_area, 'Bazar');
  // TV hint from KNJ (empty synced list) assigns Electrónicos agent.
  const c2 = conv(state, 'co-a', 'conv-tv');
  const r2 = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-tv',
     text: 'quiero una TV',
     signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r2.routed, true);
  assert.equal(r2.agent_id, 'barao-elec');
  assert.equal(c2.assignment_area, 'Electrónicos');
  // Cosméticos was never created: queue with reason, never invented.
  const c3 = conv(state, 'co-a', 'conv-cos');
  const r3 = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-cos',
     text: 'quiero un labial',
     signal: {area: 'Cosméticos', confidence: 0.95}}, queryFn);
  assert.equal(r3.routed, false);
  assert.equal(c3.assignee_id, null);
  assert.match(c3.assignment_reason, /área no registrada\/inactiva: Cosméticos/);
  assert.equal(state.ruleInserts.length, 0);
});

test('area name itself routes even with empty keywords; inactive rule wins', async () => {
  const d = classifyConversation({text: 'pasame con bazar por favor',
    rules: [{area: 'Bazar', enabled: true, priority: 10, keywords: []}]});
  assert.equal(d.area, 'Bazar');
  assert.ok(d.confidence >= 0.65, String(d.confidence));
  const {mergeAreaRules} = await import('../server/agent-areas.js');
  const merged = mergeAreaRules(
    [{area: 'Bazar', enabled: false, keywords: []}],
    [{role: 'agent', is_active: true, agent_area: 'Bazar',
      agent_secondary_areas: ['Hogar']}]);
  assert.deepEqual(merged.map(r => r.area), ['Hogar']);
});
