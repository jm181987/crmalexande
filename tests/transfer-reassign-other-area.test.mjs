import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  classifyConversation, extractBotNamedArea, extractRejectedBotArea,
  extractRoutingSignal, mergeAreaRules, routeConversationByArea,
  DEFAULT_AREA_RULES
} from '../server/agent-areas.js';
import {normalizeKnjproWebhook} from '../server/knjpro.js';
import {shapeAssignmentAlert} from '../server/assignment-alerts.js';

const RULES = [...DEFAULT_AREA_RULES,
  {area: 'Bazar', enabled: true, priority: 10, keywords: []}];

// Minimal in-memory DB honouring the company filters and the manual
// guard semantics of the real SQL (assignment_manual=false OR $override).
function fakeDb() {
  const state = {
    settings: {'co-a': {enabled: true}, 'co-b': {enabled: true}},
    rules: {'co-a': RULES.map(r => ({...r})), 'co-b': RULES.map(r => ({...r}))},
    users: [
      {id: 'ana-bazar', company_id: 'co-a', name: 'Ana Pérez', role: 'agent',
       is_active: true, agent_area: 'Bazar', agent_secondary_areas: []},
      {id: 'bruno-elec', company_id: 'co-a', name: 'Bruno Díaz', role: 'agent',
       is_active: true, agent_area: 'Electrónicos', agent_secondary_areas: []},
      {id: 'vera-ventas', company_id: 'co-a', name: 'Vera López', role: 'agent',
       is_active: true, agent_area: 'Ventas', agent_secondary_areas: []},
      {id: 'owner-a', company_id: 'co-a', name: 'Olga Owner', role: 'owner',
       is_active: true, agent_area: null, agent_secondary_areas: []},
      {id: 'beto-bazar', company_id: 'co-b', name: 'Beto Bazar', role: 'agent',
       is_active: true, agent_area: 'Bazar', agent_secondary_areas: []}
    ],
    conversations: new Map(), recent: new Map(), events: [], pauses: []
  };
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('crm_agent_area_settings') && s.startsWith('SELECT')) {
      const row = state.settings[params[0]];
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    if (s.includes('SELECT attention_mode FROM conversations')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      return {rowCount: conv ? 1 : 0,
        rows: conv ? [{attention_mode: conv.attention_mode || 'ai'}] : []};
    }
    if (s.includes('FROM conversations WHERE id=$1 AND company_id=$2')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      return {rowCount: conv ? 1 : 0, rows: conv ? [{...conv}] : []};
    }
    if (s.includes("direction='inbound'")) {
      const bodies = [...(state.recent.get(params[0]) || [])].reverse();
      return {rowCount: bodies.length, rows: bodies.map(body => ({body}))};
    }
    if (s.includes('crm_agent_area_rules') && s.includes('SELECT')) {
      const rows = state.rules[params[0]] || [];
      return {rowCount: rows.length, rows};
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
    if (s.includes('SELECT phone FROM contacts')) {
      return {rowCount: 1, rows: [{phone: '59894920949'}]};
    }
    if (s.includes('crm_knjpro_contact_ai') ||
        s.includes('crm_builderbot_contact_ai')) {
      state.pauses.push(params);
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE conversations')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      if (!conv) return {rowCount: 0, rows: []};
      if (s.includes("assignment_source='human_request'")) {
        conv.assignee_id = params[2]; conv.assignment_area = params[3];
        conv.assignment_source = 'human_request';
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
        conv.assignment_manual = true; conv.attention_mode = 'human';
      } else if (s.includes('SET assignment_reason=$3')) {
        if (!conv.assignment_manual) return {rowCount: 0, rows: []};
        conv.assignment_reason = params[2];
      } else if (s.includes('assignment_source=$7')) {
        if (conv.assignment_manual && !params[7]) {
          return {rowCount: 0, rows: []};
        }
        conv.assignee_id = params[2]; conv.assignment_area = params[3];
        conv.assignment_source = params[6];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
        conv.assignment_manual = false;
      } else if (s.includes("assignment_source='general_queue'")) {
        if (conv.assignment_manual) return {rowCount: 0, rows: []};
        if (s.includes('assignee_id=NULL')) conv.assignee_id = null;
        conv.assignment_area = null;
        conv.assignment_source = 'general_queue';
        conv.assignment_reason = params[2];
        conv.assignment_confidence = params[3];
      } else if (s.includes("assignment_source='area_unassigned'")) {
        if (conv.assignment_manual) return {rowCount: 0, rows: []};
        if (params[4]) conv.assignee_id = null;
        conv.assignment_area = params[2];
        conv.assignment_source = 'area_unassigned';
        conv.assignment_reason = params[3];
        conv.assignment_confidence = params[5];
      } else if (s.includes('assignment_source=$4')) {
        if (conv.assignment_manual) return {rowCount: 0, rows: []};
        conv.assignee_id = null; conv.assignment_area = params[2];
        conv.assignment_source = params[3];
        conv.assignment_reason = params[4];
        conv.assignment_confidence = params[5];
      }
      return {rowCount: 1, rows: []};
    }
    if (s.startsWith('UPDATE contacts')) return {rowCount: 1, rows: []};
    if (s.includes('crm_assignment_events')) {
      state.events.push({company_id: params[0], conversation_id: params[1],
        assignee_id: params[2], area: params[3], source: params[4],
        reason: params[5], confidence: params[6]});
      return {rowCount: 1, rows: []};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 90));
  };
  return {state, queryFn};
}
const conv = (state, company, id, extra = {}) => {
  const row = {id, contact_id: 'c-' + id, assignee_id: null,
    assignment_area: null, assignment_source: null, assignment_manual: false,
    assignment_reason: null, attention_mode: 'ai', ...extra};
  state.conversations.set(company + ':' + id, row);
  return row;
};
const pauseDeps = calls => ({
  setKnjproAiPaused: async (companyId, phone, paused) => {
    calls.push(['knj', companyId, phone, paused]);
    return {paused, remote_applied: true};
  },
  setBuilderbotAiPaused: async (companyId, phone, paused) => {
    calls.push(['builderbot', companyId, phone, paused]);
    return {paused, remote_applied: true};
  }
});

test('1. «quiero comprar una tv»: Electrónicos >=65%, Ventas genérico no hunde', () => {
  const d = classifyConversation({text: 'quiero comprar una tv', rules: RULES});
  assert.equal(d.area, 'Electrónicos');
  assert.ok(d.confidence >= 0.65, String(d.confidence));
  const d2 = classifyConversation(
    {text: 'quiero comprar, pasame el precio de un televisor', rules: RULES});
  assert.equal(d2.area, 'Electrónicos');
  assert.ok(d2.confidence >= 0.65, String(d2.confidence));
});

test('1. producto de otra área reasigna aunque ya tenga responsable', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-1', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'area'});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-1', text: 'quiero comprar una tv'}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.changed, true);
  assert.equal(c.assignee_id, 'bruno-elec');
  assert.equal(c.assignment_area, 'Electrónicos');
  // Modal for the new responsible: assignment event to Bruno only.
  const ev = state.events.at(-1);
  assert.equal(ev.assignee_id, 'bruno-elec');
  assert.equal(shapeAssignmentAlert({...ev, id: 'e1'}, 'bruno-elec').modal, true);
  assert.equal(shapeAssignmentAlert({...ev, id: 'e1'}, 'ana-bazar').modal, false);
  assert.equal(r.derivation_message,
    'Te derivo con Bruno, de Electrónicos, que continúa tu atención.');
});

test('1. tema nuevo no arrastra el área de los últimos 5 inbound', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-ctx', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'area'});
  state.recent.set('conv-ctx', [
    'busco vasos y platos para la cocina', 'una olla grande también',
    'quiero comprar una tv']);
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-ctx', text: 'quiero comprar una tv'}, queryFn);
  assert.equal(r.area, 'Electrónicos');
  assert.equal(c.assignee_id, 'bruno-elec');
  // Vague follow-up keeps the current responsible.
  const r2 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-ctx', text: 'gracias!'}, queryFn);
  assert.equal(c.assignee_id, 'bruno-elec');
  assert.notEqual(r2.agent_id, 'ana-bazar');
  // Generic follow-up does not pull away from the specific area.
  const r3 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-ctx', text: '¿precio?'}, queryFn);
  assert.equal(r3.reason, 'generic_followup');
  assert.equal(c.assignee_id, 'bruno-elec');
});

test('2. áreas solo en agentes rutean por productos derivados', async () => {
  const merged = mergeAreaRules([], [
    {role: 'agent', is_active: true, agent_area: 'Electrónicos',
     agent_secondary_areas: ['Bazar']}]);
  assert.ok(merged[0].keywords.includes('tv'));
  assert.ok(merged[1].keywords.includes('olla'));
  const {state, queryFn} = fakeDb();
  state.rules['co-a'] = [];
  const c1 = conv(state, 'co-a', 'conv-agent-tv');
  const r1 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-agent-tv', text: 'quiero un televisor'}, queryFn);
  assert.equal(r1.agent_id, 'bruno-elec');
  assert.equal(c1.assignment_area, 'Electrónicos');
  const c2 = conv(state, 'co-a', 'conv-agent-bazar');
  const r2 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-agent-bazar', text: 'busco una olla y vasos'},
    queryFn);
  assert.equal(r2.agent_id, 'ana-bazar');
  assert.equal(c2.assignment_area, 'Bazar');
});

test('3. «Te derivo con Ana, de Bazar» captura Bazar, no Ana inválida', () => {
  const text = 'Te derivo con Ana, de Bazar, que continúa tu atención.';
  assert.equal(extractBotNamedArea(text, RULES), 'Bazar');
  assert.equal(extractRejectedBotArea(text, RULES), null);
  const d = classifyConversation({text: 'quiero comprar', rules: RULES,
    botText: text});
  assert.equal(d.area, 'Bazar');
  assert.equal(d.rejected_area, undefined);
});

test('4. duplicados KNJ re-rutean igual que BuilderBot/Evolution', () => {
  const knj = readFileSync(new URL('../server/knjpro-messaging.js',
    import.meta.url), 'utf8');
  assert.doesNotMatch(knj, /stored \|\| !identity\.assignee_id/);
  assert.match(knj, /Duplicate webhook deliveries re-route/);
  const bb = readFileSync(new URL('../server/builderbot.js',
    import.meta.url), 'utf8');
  assert.match(bb, /if\(existing\.rowCount\)\{const routing=await routeInboundByArea/);
  const evo = readFileSync(new URL('../server/evolution-instances.js',
    import.meta.url), 'utf8');
  assert.match(evo, /if\(dup\.rowCount\)\{[^}]*routeInboundByArea/);
});

test('5. señal bot <65% no pisa keywords confiables', () => {
  const d = classifyConversation({text: 'quiero comprar una tv',
    rules: RULES, signal: {area: 'Ventas', confidence: 0.5}});
  assert.equal(d.area, 'Electrónicos');
  assert.ok(d.confidence >= 0.65);
  assert.equal(d.signal_ignored, 'Ventas');
  // Confident signal still mandates its valid area.
  const d2 = classifyConversation({text: 'hola', rules: RULES,
    signal: {area: 'Bazar', confidence: 0.9}});
  assert.equal(d2.area, 'Bazar');
});

test('5. pedido explícito es/pt asigna área válida', async () => {
  for (const text of ['transferime a Bazar', 'me transfiram para o bazar',
      'pasame con bazar por favor', 'quero falar com o bazar']) {
    const {state, queryFn} = fakeDb();
    const c = conv(state, 'co-a', 'conv-x', {assignee_id: 'vera-ventas',
      assignment_area: 'Ventas', assignment_source: 'area'});
    const r = await routeConversationByArea({companyId: 'co-a',
      conversationId: 'conv-x', text}, queryFn);
    assert.equal(r.routed, true, text);
    assert.equal(c.assignee_id, 'ana-bazar', text);
    assert.equal(c.assignment_area, 'Bazar', text);
  }
});

test('5. «quiero hablar con una persona»: humano + IA pausada', async () => {
  const {state, queryFn} = fakeDb();
  const calls = [];
  const c = conv(state, 'co-a', 'conv-human', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'area'});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-human', text: 'quiero hablar con una persona',
    pauseDeps: pauseDeps(calls)}, queryFn);
  assert.equal(r.routed, true);
  assert.equal(r.human_request, true);
  assert.equal(r.attention_mode, 'human');
  assert.equal(r.ai_paused, true);
  assert.equal(c.assignee_id, 'ana-bazar', 'current responsible stays');
  assert.equal(c.attention_mode, 'human');
  assert.deepEqual(calls.map(x => x[0]), ['knj', 'builderbot']);
  assert.ok(calls.every(x => x[3] === true), 'AI paused on both providers');
  assert.equal(state.events.at(-1).source, 'human_request');
  // Unassigned: available responsible takes it.
  const c2 = conv(state, 'co-a', 'conv-human-2');
  const r2 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-human-2', text: 'quero falar com um atendente',
    pauseDeps: pauseDeps([])}, queryFn);
  assert.equal(r2.routed, true);
  assert.ok(c2.assignee_id);
  assert.equal(c2.attention_mode, 'human');
});

test('5. señal humana del bot KNJ (routing.human) se acepta', async () => {
  assert.deepEqual(extractRoutingSignal({routing: {human: true}}),
    {area: null, confidence: null, human: true});
  const event = normalizeKnjproWebhook({event: 'message.received',
    instance_id: 3, message: {id: 'm1', from: '59894920949', body: 'ok',
      routing: {human: true, confidence: 0.9}}});
  assert.equal(event.routing.human, true);
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-human-signal',
    {assignee_id: 'bruno-elec', assignment_area: 'Electrónicos',
     assignment_source: 'area'});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-human-signal', text: 'ok',
    signal: event.routing, pauseDeps: pauseDeps([])}, queryFn);
  assert.equal(r.human_request, true);
  assert.equal(c.assignee_id, 'bruno-elec');
  assert.equal(c.attention_mode, 'human');
});

test('6. manual: explícito/producto claro reasigna; débil/genérico no', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-manual', {assignee_id: 'vera-ventas',
    assignment_area: 'Ventas', assignment_source: 'manual',
    assignment_manual: true});
  // Weak/generic: manual holds, visible reason recorded.
  const weak = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-manual', text: 'quiero comprar, ¿precio?'}, queryFn);
  assert.equal(weak.reason, 'manual');
  assert.equal(c.assignee_id, 'vera-ventas');
  assert.match(c.assignment_reason, /Asignación manual se mantiene/);
  // Clear product of another area reassigns over manual.
  const strong = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-manual', text: 'quiero comprar una tv'}, queryFn);
  assert.equal(strong.routed, true);
  assert.equal(c.assignee_id, 'bruno-elec');
  assert.equal(c.assignment_manual, false);
  assert.match(c.assignment_reason, /reasigna sobre asignación manual/);
  // Explicit transfer reassigns over manual too.
  const c2 = conv(state, 'co-a', 'conv-manual-2',
    {assignee_id: 'vera-ventas', assignment_area: 'Ventas',
     assignment_source: 'manual', assignment_manual: true});
  const explicit = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-manual-2', text: 'transferime a Bazar'}, queryFn);
  assert.equal(explicit.routed, true);
  assert.equal(c2.assignee_id, 'ana-bazar');
});

test('7. Cosméticos inexistente: no se crea/nombra/asigna, cola con motivo', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'co-a', 'conv-cos');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-cos', text: 'transferime a cosméticos'}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(c.assignee_id, null);
  assert.equal(c.assignment_source, 'general_queue');
  assert.match(c.assignment_reason,
    /área no registrada\/inactiva: cosméticos · cola general/);
  assert.ok(!state.rules['co-a'].some(rule => rule.area === 'Cosméticos'));
  // Inactive rule excludes even an agent-loaded area.
  state.rules['co-a'] = RULES.map(rule => rule.area === 'Bazar'
    ? {...rule, enabled: false} : {...rule});
  const c2 = conv(state, 'co-a', 'conv-bazar-inactive');
  const r2 = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-bazar-inactive', text: 'transferime a Bazar'},
    queryFn);
  assert.equal(r2.routed, false);
  assert.equal(c2.assignee_id, null);
  assert.match(c2.assignment_reason, /área no registrada\/inactiva: Bazar/);
});

test('8. multiempresa: Bazar de co-b nunca asigna agentes de co-a', async () => {
  const {state, queryFn} = fakeDb();
  const b = conv(state, 'co-b', 'conv-b');
  const r = await routeConversationByArea({companyId: 'co-b',
    conversationId: 'conv-b', text: 'transferime a Bazar'}, queryFn);
  assert.equal(r.agent_id, 'beto-bazar');
  assert.equal(b.assignee_id, 'beto-bazar');
  assert.ok(state.events.every(e => e.company_id === 'co-b'));
});
