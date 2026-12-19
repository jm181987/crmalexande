import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeKnjproWebhook, normalizeKnjproHistoryMessage} from '../server/knjpro.js';
import {messageIdentity} from '../src/message-identity.js';

test('KNJ direction in/out (webhook + history) maps to inbound/outbound', () => {
  const customer = normalizeKnjproWebhook({event: 'message.received', instance_id: 3,
    message: {id: 1, direction: 'in', origin: 'contact', contact_name: 'María',
      contact: {phone: '59894920949', push_name: 'María'}, body: 'Hola'}});
  assert.equal(customer.direction, 'inbound');
  assert.equal(customer.origin, 'contact');

  const bot = normalizeKnjproHistoryMessage(
    {id: 2, direction: 'out', origin: 'bot', contact_name: 'María', body: 'Bot'},
    '3', '59894920949', 'María');
  assert.equal(bot.direction, 'outbound');
  assert.equal(bot.origin, 'bot');

  const human = normalizeKnjproHistoryMessage(
    {id: 3, direction: 'out', origin: 'human', body: 'Humano'},
    '3', '59894920949', 'María');
  assert.equal(human.direction, 'outbound');
  assert.equal(human.origin, 'human');

  // Origin alone decides when direction is missing.
  const botNoDirection = normalizeKnjproHistoryMessage(
    {id: 4, origin: 'bot', body: 'Bot'}, '3', '59894920949', 'María');
  assert.equal(botNoDirection.direction, 'outbound');
});

test('mixed thread: customer left, bot and human right, distinct labels', () => {
  const rows = [
    {direction: 'inbound', knjpro_origin: 'contact', external_id: 'knjpro:3:1'},
    {direction: 'outbound', knjpro_origin: 'bot', external_id: 'knjpro:3:2'},
    {direction: 'outbound', knjpro_origin: 'human', sender_id: 'u1',
      sender_name: 'Jorge', external_id: 'knjpro:3:3'},
    // Stale row synced before the in/out fix: origin still wins.
    {direction: 'inbound', knjpro_origin: 'bot', external_id: 'knjpro:3:4'}
  ].map(row => messageIdentity(row, 'María Pérez', 'es'));
  assert.deepEqual(rows.map(r => [r.kind, r.side, r.label]), [
    ['customer', 'left', '👤 María Pérez'],
    ['bot', 'right', '🤖 IA KNJ'],
    ['human', 'right', '👤 Jorge'],
    ['bot', 'right', '🤖 IA KNJ']
  ]);
});

test('other providers keep previous identity behaviour', () => {
  assert.deepEqual(
    messageIdentity({direction: 'inbound', external_id: 'evo:1'}, 'María', 'es'),
    {kind: 'customer', side: 'left', label: null, name: 'María'});
  assert.equal(
    messageIdentity({direction: 'outbound', sender_name: 'Ana'}, 'María', 'es').label, 'Ana');
});
