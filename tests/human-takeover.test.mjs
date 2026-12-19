import test from 'node:test';
import assert from 'node:assert/strict';
import {takeoverConversation, releaseToAi, setAllAiPaused}
  from '../server/human-takeover.js';
import {attentionLabel, isHumanAttention} from '../src/attention-label.js';
import {canSeeConversation} from '../server/conversation-queries.js';

const COMPANY = 'company-barao';
function fakeDb() {
  const conv = {id: 'conv-1', company_id: COMPANY, assignee_id: 'agent-bazar',
    assignment_area: 'Bazar', attention_mode: 'ai', attention_area: null,
    phone: '59894920949', assignee_name: 'Ana', assignee_area: 'Bazar'};
  const pauses = {knj: [], builderbot: []};
  const queryFn = async (sql, args) => {
    if (sql.includes('FROM conversations v')) {
      // agent visibility: only own chats
      if (sql.includes('v.assignee_id=$3') && args[2] !== conv.assignee_id) {
        return {rows: [], rowCount: 0};
      }
      return {rows: [{...conv}], rowCount: 1};
    }
    if (sql.includes('UPDATE conversations') && sql.includes('attention_mode')) {
      conv.attention_mode = args[2];
      conv.attention_area = args[3] || conv.assignment_area;
      return {rows: [{...conv}], rowCount: 1};
    }
    if (sql.includes('crm_knjpro_contact_ai')) { pauses.knj.push(args[2]); return {rows: [], rowCount: 1}; }
    if (sql.includes('crm_builderbot_contact_ai')) { pauses.builderbot.push(args[2]); return {rows: [], rowCount: 1}; }
    return {rows: [], rowCount: 0};
  };
  const remote = {knj: [], builderbot: []};
  const deps = {
    setKnjproAiPaused: async (c, phone, paused) => {
      remote.knj.push(paused); return {paused, remote_applied: true};
    },
    setBuilderbotAiPaused: async (c, phone, paused) => {
      remote.builderbot.push(paused); return {paused, remote_applied: true};
    }
  };
  return {conv, pauses, remote, queryFn, deps};
}
const agent = {id: 'agent-bazar', role: 'agent', company_id: COMPANY};

test('takeover pauses every attending AI and labels human + area', async () => {
  const {conv, pauses, remote, queryFn, deps} = fakeDb();
  const r = await takeoverConversation(
    {companyId: COMPANY, conversationId: 'conv-1', user: agent}, queryFn, deps);
  assert.equal(r.attention_mode, 'human');
  assert.equal(r.area, 'Bazar');
  assert.deepEqual(remote.knj, [true]);
  assert.deepEqual(remote.builderbot, [true]);
  assert.deepEqual(pauses.knj, [true]);
  assert.deepEqual(pauses.builderbot, [true]);
  assert.equal(conv.attention_mode, 'human');
  const label = attentionLabel({...conv, company_name: 'Barão Free Shop'}, 'es');
  assert.equal(label, '👤 Ana · Bazar · Atención humana · IA pausada');
  assert.ok(isHumanAttention(conv));
});

test('before takeover the AI attends with detected area', () => {
  const label = attentionLabel({attention_mode: 'ai', assignment_area: 'Electrónicos',
    assignment_confidence: 0.92, assignee_name: 'Ana',
    company_name: 'ZARKO CRM'}, 'es');
  assert.equal(label,
    '🤖 ZARKO CRM IA · Electrónicos área detectada · 92% · asignado a Ana');
});

test('release reactivates AI and label returns to company IA + area', async () => {
  const {conv, remote, queryFn, deps} = fakeDb();
  await takeoverConversation({companyId: COMPANY, conversationId: 'conv-1', user: agent}, queryFn, deps);
  const r = await releaseToAi({companyId: COMPANY, conversationId: 'conv-1', user: agent}, queryFn, deps);
  assert.equal(r.attention_mode, 'ai');
  assert.deepEqual(remote.knj, [true, false]);
  assert.deepEqual(remote.builderbot, [true, false]);
  assert.match(attentionLabel({...conv, company_name: 'Barão Free Shop'}, 'es'),
    /^🤖 Barão Free Shop IA · Bazar/);
});

test('another agent cannot take or see the chat; owner sees all', async () => {
  const {queryFn, deps} = fakeDb();
  const other = {id: 'agent-ventas', role: 'agent', company_id: COMPANY};
  assert.equal(await takeoverConversation(
    {companyId: COMPANY, conversationId: 'conv-1', user: other}, queryFn, deps), null);
  const conv = {company_id: COMPANY, assignee_id: 'agent-bazar'};
  assert.equal(canSeeConversation(other, conv), false);
  assert.equal(canSeeConversation(agent, conv), true);
  assert.equal(canSeeConversation(
    {id: 'owner-1', role: 'owner', company_id: COMPANY}, conv), true);
  assert.equal(canSeeConversation(
    {id: 'x', role: 'owner', company_id: 'zarko'}, conv), false);
});

test('unconfigured provider does not block takeover', async () => {
  const {queryFn} = fakeDb();
  const r = await setAllAiPaused(
    {companyId: COMPANY, phone: '59894920949', paused: true, userId: agent.id},
    queryFn, {
      setKnjproAiPaused: async () => { throw Object.assign(new Error('knjpro_not_configured'), {status: 503}); },
      setBuilderbotAiPaused: async () => ({paused: true, remote_applied: true})
    });
  assert.equal(r.builderbot.paused, true);
  assert.deepEqual(r.warnings, []);
});
