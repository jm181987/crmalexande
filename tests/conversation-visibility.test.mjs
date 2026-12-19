import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canSeeConversation, conversationListRows, chatMessageRows
} from '../server/conversation-queries.js';

const ana = {id: 'agent-ana', role: 'agent', company_id: 'co-1'};
const beto = {id: 'agent-beto', role: 'agent', company_id: 'co-1'};
const owner = {id: 'owner-1', role: 'owner', company_id: 'co-1'};
const support = {id: 'admin-global', role: 'owner', company_id: 'co-1',
  support_mode: true, home_company_id: 'co-home'};

const chats = [
  {id: 'conv-ana', company_id: 'co-1', contact_id: 'ct-1',
   assignee_id: 'agent-ana', assignee_name: 'Ana', assignment_area: 'Ventas',
   assignee_area: 'Ventas', contact_name: 'Cliente A', contact_phone: '5981'},
  {id: 'conv-beto', company_id: 'co-1', contact_id: 'ct-2',
   assignee_id: 'agent-beto', assignee_name: 'Beto', assignment_area: 'Soporte',
   assignee_area: 'Soporte', contact_name: 'Cliente B', contact_phone: '5982'},
  {id: 'conv-queue', company_id: 'co-1', contact_id: 'ct-3',
   assignee_id: null, assignee_name: null, assignment_area: null,
   assignee_area: null, contact_name: 'Cliente Cola', contact_phone: '5983'}
];

// Fake DB honouring the company + assignee filters in the real SQL.
function fakeQuery(calls) {
  return async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    calls.push({sql: s, params});
    if (s.includes('FROM conversations v JOIN companies')) {
      let rows = chats.filter(c => c.company_id === params[0]);
      if (s.includes('v.assignee_id=$2')) {
        rows = rows.filter(c => c.assignee_id === params[1]);
      }
      return {rowCount: rows.length, rows};
    }
    if (s.includes("custom_fields->>'whatsapp_lid' AS lid")) {
      let conv = chats.find(c => c.id === params[0] && c.company_id === params[1]);
      if (conv && s.includes('v.assignee_id=$3') && conv.assignee_id !== params[2]) {
        conv = null;
      }
      return {rowCount: conv ? 1 : 0,
        rows: conv ? [{contact_id: conv.contact_id, phone: conv.contact_phone,
          lid: null}] : []};
    }
    if (s.includes('SELECT v.id FROM conversations')) {
      return {rowCount: 1, rows: [{id: params[0]}]};
    }
    if (s.includes('FROM messages m')) {
      return {rowCount: 1, rows: [{id: 'msg-1', direction: 'inbound',
        body: 'hola', created_at: '2026-12-19T00:00:00Z'}]};
    }
    throw new Error('unexpected SQL: ' + s.slice(0, 100));
  };
}

test('visibility rule: only responsible agent, owner and support see all', () => {
  assert.equal(canSeeConversation(ana, chats[0]), true);
  assert.equal(canSeeConversation(ana, chats[1]), false);
  assert.equal(canSeeConversation(beto, chats[0]), false);
  assert.equal(canSeeConversation(ana, chats[2]), false, 'queue not for agents');
  for (const chat of chats) {
    assert.equal(canSeeConversation(owner, chat), true);
    assert.equal(canSeeConversation(support, chat), true);
  }
  assert.equal(canSeeConversation(owner,
    {...chats[0], company_id: 'co-otra'}), false, 'never cross-company');
});

test('list: each agent only own chats; owner/support all with badge data', async () => {
  const anaRows = await conversationListRows(ana, fakeQuery([]));
  assert.deepEqual(anaRows.map(r => r.id), ['conv-ana']);
  const betoRows = await conversationListRows(beto, fakeQuery([]));
  assert.deepEqual(betoRows.map(r => r.id), ['conv-beto']);
  const ownerRows = await conversationListRows(owner, fakeQuery([]));
  assert.deepEqual(ownerRows.map(r => r.id),
    ['conv-ana', 'conv-beto', 'conv-queue']);
  // Badge responsable · área available to the owner on every assigned chat.
  assert.equal(ownerRows[0].assignee_name + ' · ' + ownerRows[0].assignment_area,
    'Ana · Ventas');
  assert.equal(ownerRows[1].assignee_name + ' · ' + ownerRows[1].assignment_area,
    'Beto · Soporte');
  const supportRows = await conversationListRows(
    {...support, company_id: 'co-1'}, fakeQuery([]));
  assert.equal(supportRows.length, 3);
});

test('thread: agent cannot open another responsible chat; owner can', async () => {
  assert.equal(await chatMessageRows(ana, 'conv-beto', null, fakeQuery([])), null);
  assert.equal(await chatMessageRows(beto, 'conv-ana', null, fakeQuery([])), null);
  assert.equal(await chatMessageRows(ana, 'conv-queue', null, fakeQuery([])), null);
  const own = await chatMessageRows(ana, 'conv-ana', null, fakeQuery([]));
  assert.equal(own.rows.length, 1);
  const ownerThread = await chatMessageRows(owner, 'conv-beto', null, fakeQuery([]));
  assert.equal(ownerThread.rows.length, 1);
  const supportThread = await chatMessageRows(support, 'conv-queue', null, fakeQuery([]));
  assert.equal(supportThread.rows.length, 1);
});
