import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  classifyConversation, extractBotNamedArea, extractRejectedBotArea,
  guardOutboundBotText, maybeSendDerivationNotice,
  routeConversationByArea, validateOutboundAreaTransfer
} from '../server/agent-areas.js';

// Barão: Bazar/Electrónicos created+active, Cosméticos never created
// active (inactive rule only). Hard rule: a bot/AI derivation may only
// name an active user-created area of THIS company (rules + agent_area).
const RULES = [
  {area: 'Bazar', enabled: true, priority: 10, keywords: ['bazar', 'vaso']},
  {area: 'Electrónicos', enabled: true, priority: 20, keywords: ['tv']},
  {area: 'Cosméticos', enabled: false, priority: 10, keywords: ['crema']}
];
const RULES_COS_ACTIVE = RULES.map(r => r.area === 'Cosméticos'
  ? {...r, enabled: true} : {...r});

function fakeDb({cosActive = false} = {}) {
  const state = {
    rules: {'co-a': (cosActive ? RULES_COS_ACTIVE : RULES)
      .map(r => ({...r, area_name: r.area}))},
    users: [
      {id: 'ana-bazar', company_id: 'co-a', name: 'Ana Pérez', role: 'agent',
       is_active: true, agent_area: 'Bazar', agent_secondary_areas: []},
      {id: 'bruno-elec', company_id: 'co-a', name: 'Bruno Díaz', role: 'agent',
       is_active: true, agent_area: 'Electrónicos', agent_secondary_areas: []},
      ...(cosActive
        ? [{id: 'ceci-cos', company_id: 'co-a', name: 'Ceci Ríos',
            role: 'agent', is_active: true, agent_area: 'Cosméticos',
            agent_secondary_areas: []}]
        : [])
    ],
    conversations: new Map(), events: []
  };
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('crm_agent_area_settings')) {
      return {rowCount: 1, rows: [{enabled: true, min_confidence: 0.65}]};
    }
    if (s.includes('u.name AS assignee_name')) {
      const conv = state.conversations.get(params[1] + ':' + params[0]);
      if (!conv) return {rowCount: 0, rows: []};
      const user = state.users.find(u => u.id === conv.assignee_id &&
        u.company_id === params[1]);
      return {rowCount: 1, rows: [{...conv,
        assignee_name: user?.name || null,
        assignment_updated_at: new Date().toISOString(),
        attention_mode: conv.attention_mode || 'ai'}]};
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
    if (s.includes("direction='inbound'")) return {rowCount: 0, rows: []};
    if (s.includes('sender_id IS NOT NULL')) return {rowCount: 0, rows: []};
    if (s.includes("m.direction='outbound' AND m.body=$3")) {
      return {rowCount: 0, rows: []};
    }
    if (s.includes('crm_contact_consents')) {
      return {rowCount: 1, rows: [{opted_in: true}]};
    }
    if (s.includes('crm_agent_area_rules') && s.includes('SELECT')) {
      const rows = state.rules[params[0]] || [];
      return {rowCount: rows.length, rows};
    }
    if (s.includes('FROM users')) {
      const rows = state.users.filter(u => u.company_id === params[0])
        .map(u => ({...u, open_conversations: 0}));
      return {rowCount: rows.length, rows};
    }
    if (s.includes('SELECT phone FROM contacts')) {
      return {rowCount: 1, rows: [{phone: '59894920949'}]};
    }
    if (s.includes('crm_knjpro_contact_ai') ||
        s.includes('crm_builderbot_contact_ai')) {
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
const conv = (state, id, extra = {}) => {
  const row = {id, contact_id: 'c-' + id, assignee_id: null,
    assignment_area: null, assignment_source: null, assignment_manual: false,
    assignment_reason: null, assignment_confidence: null,
    attention_mode: 'ai', ...extra};
  state.conversations.set('co-a:' + id, row);
  return row;
};

test('detection: every derivation phrasing to Cosméticos is rejected', () => {
  for (const text of [
    'Te va a pasar al área Cosméticos para ayudarte.',
    'Va a pasar a Cosméticos.',
    'Te voy a derivar con Cosméticos.',
    'Queda derivado a Cosméticos.',
    'Derivación a Cosméticos en curso.',
    'Vou transferir você para o setor de Cosméticos.',
    'Cosméticos se encargará de tu consulta.',
    'Te derivo con Ana, de Cosméticos, que continúa tu atención.',
    'Te atiende el sector de Cosméticos.'
  ]) {
    assert.equal(extractRejectedBotArea(text, RULES), 'Cosméticos', text);
    assert.equal(extractBotNamedArea(text, RULES), null, text);
  }
  // Valid active areas keep deriving; product mentions and negations
  // are not derivations.
  assert.equal(extractBotNamedArea('Te paso con el área de Bazar.', RULES),
    'Bazar');
  assert.equal(extractBotNamedArea('Derivación a Electrónicos.', RULES),
    'Electrónicos');
  assert.equal(extractRejectedBotArea(
    'Tenemos cosméticos en oferta esta semana.', RULES), null);
  assert.equal(extractRejectedBotArea('Puedo pasar a buscarlo mañana.',
    RULES), null);
  assert.equal(extractBotNamedArea(
    'No te derivo a Cosméticos, te atiende Bazar.', RULES), 'Bazar');
  // With Cosméticos created+active, the same text is a valid area.
  assert.equal(extractBotNamedArea(
    'Te derivo al sector de Cosméticos.', RULES_COS_ACTIVE), 'Cosméticos');
});

test('outbound guard: sanitize or block invalid derivation, pass valid', () => {
  const blocked = validateOutboundAreaTransfer(
    'Te derivo al sector de Cosméticos.', RULES);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.text, null);
  assert.equal(blocked.rejected_reason,
    'área no registrada/inactiva: Cosméticos');

  const sanitized = validateOutboundAreaTransfer(
    '¡Perfecto! Te derivo al sector de Cosméticos. ' +
    'Enseguida te ayudan con el precio.', RULES);
  assert.equal(sanitized.ok, false);
  assert.equal(sanitized.blocked, false);
  assert.ok(!/cosm/i.test(sanitized.text), sanitized.text);
  assert.match(sanitized.text, /precio/);

  const clause = validateOutboundAreaTransfer(
    'Te derivo con Ana, de Cosméticos, que continúa tu atención.', RULES);
  assert.equal(clause.blocked, true);
  assert.equal(clause.text, null);

  for (const text of [
    'Te derivo con Ana, de Bazar, que continúa tu atención.',
    'Te derivo con Bruno, de Electrónicos, que continúa tu atención.',
    'Tenemos cosméticos en oferta esta semana.'
  ]) {
    const ok = validateOutboundAreaTransfer(text, RULES);
    assert.equal(ok.ok, true, text);
    assert.equal(ok.text, text);
  }
  assert.equal(validateOutboundAreaTransfer(
    'Te derivo al sector de Cosméticos.', RULES_COS_ACTIVE).ok, true);
});

test('guard loads only this company active areas, fail-closed', async () => {
  const {queryFn} = fakeDb();
  const blocked = await guardOutboundBotText('co-a',
    'Va a pasar a Cosméticos.', queryFn);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.rejected_area, 'Cosméticos');
  const ok = await guardOutboundBotText('co-a',
    'Te derivo al sector de Bazar.', queryFn);
  assert.equal(ok.ok, true);

  const cos = fakeDb({cosActive: true});
  assert.equal((await guardOutboundBotText('co-a',
    'Te derivo al sector de Cosméticos.', cos.queryFn)).ok, true);

  const down = async () => { throw Object.assign(new Error('db down'),
    {code: 'XX000'}); };
  const closed = await guardOutboundBotText('co-a',
    'Te derivo al sector de Bazar.', down);
  assert.equal(closed.ok, false, 'unverified area never named');
  assert.equal(closed.blocked, true);
  assert.equal((await guardOutboundBotText('co-a',
    'Hola, ¿en qué te ayudo?', down)).ok, true);
});

test('routing: Cosméticos claim queues general, never assigns/creates', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'conv-cos');
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-cos', text: 'quiero una crema',
    botText: 'Va a pasar a Cosméticos para ayudarte.'}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(r.reason, 'general_queue');
  assert.equal(r.rejected_area, 'Cosméticos');
  assert.equal(c.assignee_id, null);
  assert.equal(c.assignment_area, null);
  assert.equal(c.assignment_source, 'general_queue');
  assert.match(c.assignment_reason,
    /área no registrada\/inactiva: Cosméticos · cola general/);
  assert.ok(state.events.every(e => e.assignee_id === null),
    'no assignment event/modal for a fake derivation');
  assert.ok(!state.rules['co-a'].some(rule =>
    rule.area === 'Cosméticos' && rule.enabled),
    'area was not created/activated');
});

test('routing: invalid claim undoes automatic pick, manual is kept', async () => {
  const {state, queryFn} = fakeDb();
  const auto = conv(state, 'conv-auto', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'area',
    assignment_confidence: 0.9});
  const r = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-auto', text: 'quiero una crema',
    botText: 'Te va a pasar al área Cosméticos.'}, queryFn);
  assert.equal(r.routed, false);
  assert.equal(auto.assignee_id, null, 'not left under a fake derivation');
  assert.equal(auto.assignment_area, null);
  assert.equal(auto.assignment_source, 'general_queue');
  assert.match(auto.assignment_reason, /Cosméticos · cola general/);
  assert.ok(state.events.every(e => e.assignee_id === null));

  const manual = conv(state, 'conv-manual', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'manual',
    assignment_manual: true});
  const rm = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-manual', text: 'quiero una crema',
    botText: 'Va a pasar a Cosméticos.'}, queryFn);
  assert.equal(rm.routed, false);
  assert.equal(manual.assignee_id, 'ana-bazar', 'human choice kept');
  assert.match(manual.assignment_reason, /Cosméticos/);
});

test('routing: valid area still wins and correction names agent+area', async () => {
  const {state, queryFn} = fakeDb();
  const c = conv(state, 'conv-bazar');
  const routing = await routeConversationByArea({companyId: 'co-a',
    conversationId: 'conv-bazar', text: 'quiero un vaso',
    botText: 'Va a pasar a Cosméticos.'}, queryFn);
  assert.equal(routing.routed, true);
  assert.equal(routing.area, 'Bazar');
  assert.equal(routing.rejected_area, 'Cosméticos');
  assert.equal(c.assignee_id, 'ana-bazar');

  const sent = [];
  const notice = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-bazar', routing,
     botText: 'Va a pasar a Cosméticos.',
     send: async text => { sent.push(text); }}, queryFn);
  assert.equal(notice.sent, true);
  assert.deepEqual(sent,
    ['Te derivo con Ana, de Bazar, que continúa tu atención.']);
});

test('derivation notice: invalid claim with no valid assignment sends nothing', async () => {
  const {state, queryFn} = fakeDb();
  // Stale automatic assignment + bot naming Cosméticos: no fake
  // «Te derivo con Ana, de Bazar» confirmation reaches the client.
  conv(state, 'conv-stale', {assignee_id: 'ana-bazar',
    assignment_area: 'Bazar', assignment_source: 'area',
    assignment_confidence: 0.9});
  const sent = [];
  const r = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-stale',
     routing: {routed: false, reason: 'general_queue',
       rejected_area: 'Cosméticos'},
     botText: 'Va a pasar a Cosméticos.',
     send: async text => { sent.push(text); }}, queryFn);
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'area_not_registered');
  assert.equal(r.rejected_area, 'Cosméticos');
  assert.deepEqual(sent, []);

  // Stale assignment_area itself is the invalid area.
  conv(state, 'conv-cos-stale', {assignee_id: 'ana-bazar',
    assignment_area: 'Cosméticos', assignment_source: 'area',
    assignment_confidence: 0.9});
  const r2 = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-cos-stale',
     routing: {routed: true, changed: true, agent_id: 'ana-bazar',
       area: 'Cosméticos', confidence: 0.9},
     botText: 'Te derivo al sector de Cosméticos.',
     send: async text => { sent.push(text); }}, queryFn);
  assert.equal(r2.sent, false);
  assert.equal(r2.reason, 'area_not_registered');
  assert.deepEqual(sent, []);
});

test('derivation notice: Bazar/Electrónicos and active Cosméticos send', async () => {
  const {state, queryFn} = fakeDb();
  conv(state, 'conv-elec', {assignee_id: 'bruno-elec',
    assignment_area: 'Electrónicos', assignment_source: 'area',
    assignment_confidence: 0.92});
  const sent = [];
  const r = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-elec',
     routing: {routed: true, changed: true, agent_id: 'bruno-elec',
       agent_name: 'Bruno Díaz', area: 'Electrónicos', confidence: 0.92},
     botText: 'Te derivo al sector de Electrónicos.',
     send: async text => { sent.push(text); }}, queryFn);
  assert.equal(r.sent, true);
  assert.deepEqual(sent,
    ['Te derivo con Bruno, de Electrónicos, que continúa tu atención.']);

  const cos = fakeDb({cosActive: true});
  conv(cos.state, 'conv-cos', {assignee_id: 'ceci-cos',
    assignment_area: 'Cosméticos', assignment_source: 'area',
    assignment_confidence: 0.9});
  const sentCos = [];
  const rc = await maybeSendDerivationNotice(
    {companyId: 'co-a', conversationId: 'conv-cos',
     routing: {routed: true, changed: true, agent_id: 'ceci-cos',
       agent_name: 'Ceci Ríos', area: 'Cosméticos', confidence: 0.9},
     botText: 'Te derivo al sector de Cosméticos.',
     send: async text => { sentCos.push(text); }}, cos.queryFn);
  assert.equal(rc.sent, true);
  assert.deepEqual(sentCos,
    ['Te derivo con Ceci, de Cosméticos, que continúa tu atención.']);
});

test('classify: signal + bot text to Cosméticos rejected, Bazar intact', () => {
  const d = classifyConversation({text: 'quiero una crema', rules: RULES,
    signal: {area: 'Cosméticos', confidence: 0.95},
    botText: 'Va a pasar a Cosméticos.'});
  assert.equal(d.rejected_area, 'Cosméticos');
  assert.ok(d.confidence < 0.65);
  const bazar = classifyConversation({text: 'quiero un vaso', rules: RULES});
  assert.equal(bazar.area, 'Bazar');
  assert.ok(bazar.confidence >= 0.65);
});

test('AI draft endpoint guards outbound text before returning it', () => {
  const src = readFileSync(
    new URL('../server/ai-reception.js', import.meta.url), 'utf8');
  assert.match(src, /guardOutboundBotText\(req\.user\.company_id,draft,query\)/);
  assert.match(src, /area_transfer_blocked/);
});
