import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyConversation, chooseAreaAgent, chooseFallbackResponsible,
  extractBotNamedArea, routeConversationByArea,
  validateAgentAreaConfig, saveAgentAreaConfig, DEFAULT_AREA_RULES
} from '../server/agent-areas.js';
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
    events: []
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
      return {rowCount: 0, rows: []};
    }
    if (s.includes('INSERT INTO public.crm_agent_area_rules')) {
      const rules = state.rules[params[0]];
      if (rules && !rules.some(r => r.area === params[2])) {
        rules.push({area: params[2], keywords: params[3], enabled: true, priority: 10});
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
    if (s.includes("role='agent'") && s.includes('FROM users WHERE')) {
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


test('TV signal creates Electrónicos area and assigns its responsible', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = DEFAULT_AREA_RULES.filter(r => r.area !== 'Electrónicos');
  state.users.push({id: 'a-electronicos', company_id: 'co-a', name: 'Elena Electrónicos',
    role: 'agent', is_active: true, agent_area: 'Electrónicos', agent_secondary_areas: []});
  const c = conv(state, 'co-a', 'conv-tv');
  const r = await routeConversationByArea(
    {companyId: 'co-a', conversationId: 'conv-tv', text: 'Quiero consultar por una TV',
     signal: {area: 'Electrónicos', confidence: 0.92}}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.area, 'Electrónicos');
  assert.equal(c.assignee_id, 'a-electronicos');
  assert.ok(state.rules['co-a'].some(rule => rule.area === 'Electrónicos'),
    'area becomes selectable for the company');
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

test('bot reply naming Bazar mandates over comprar->Ventas, creates selectable area', async () => {
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [...DEFAULT_AREA_RULES];
  const c = conv(state, 'co-a', 'conv-bazar');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-bazar', text: 'quiero comprar, ¿precio?',
    botText: '¡Perfecto! Te derivo al sector de Bazar para ayudarte.'}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.area, 'Bazar');
  assert.equal(c.assignment_area, 'Bazar', 'badge area is Bazar, not Ventas');
  assert.ok(c.assignee_id, 'responsible assigned even with no Bazar agent');
  assert.equal(c.assignment_source, 'area_fallback');
  assert.match(c.assignment_reason,
    /Bazar \d+% · sin agente del área, asignado a .+ por disponibilidad/);
  assert.ok(state.rules['co-a'].some(rule => rule.area === 'Bazar'),
    'Bazar becomes selectable in Configurar áreas');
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
  assert.equal(extractBotNamedArea('Te derivo al sector de Librería.', []), 'Librería');
  assert.equal(extractBotNamedArea('Gracias por escribirnos.', DEFAULT_AREA_RULES), null);
  const d = classifyConversation({text: 'quiero comprar precio',
    rules: DEFAULT_AREA_RULES, signal: {area: 'Bazar', confidence: 0.86}});
  assert.equal(d.area, 'Bazar', 'bot signal also mandates over keywords');
  assert.equal(d.confidence, 0.86);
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
