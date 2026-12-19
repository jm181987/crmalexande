import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeKnjproWebhook, normalizeKnjproHistoryMessage} from '../server/knjpro.js';
import {messageIdentity, companyAiName} from '../src/message-identity.js';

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
  ].map(row => messageIdentity(row, 'María Pérez', 'es', 'ZARKO CRM'));
  assert.deepEqual(rows.map(r => [r.kind, r.side, r.label]), [
    ['customer', 'left', '👤 María Pérez'],
    ['bot', 'right', '🤖 ZARKO CRM IA'],
    ['human', 'right', '👤 Jorge'],
    ['bot', 'right', '🤖 ZARKO CRM IA']
  ]);
});

test('other providers keep previous identity behaviour', () => {
  assert.deepEqual(
    messageIdentity({direction: 'inbound', external_id: 'evo:1'}, 'María', 'es'),
    {kind: 'customer', side: 'left', label: null, name: 'María'});
  assert.equal(
    messageIdentity({direction: 'outbound', sender_name: 'Ana'}, 'María', 'es').label, 'Ana');
});

test('AI label uses each registered company name, never a provider brand', () => {
  const bot = {direction: 'outbound', knjpro_origin: 'bot', external_id: 'knjpro:3:9'};
  // Two tenants see only their own registered name.
  assert.equal(messageIdentity({...bot, company_name: 'ZARKO CRM'}, 'María', 'es').label,
    '🤖 ZARKO CRM IA');
  assert.equal(messageIdentity({...bot, company_name: 'Kellypop'}, 'María', 'pt').label,
    '🤖 Kellypop IA');
  // Conversation tenant name wins over the caller's active company.
  assert.equal(messageIdentity({...bot, company_name: 'Kellypop'}, 'María', 'es', 'ZARKO CRM').name,
    'Kellypop IA');
  // Caller company is the fallback; blank names get a neutral label, no KNJ.
  assert.equal(companyAiName('  Barão   Free Shop ', 'pt'), 'Barão Free Shop IA');
  assert.equal(companyAiName('', 'es'), 'Asistente IA');
  assert.equal(companyAiName(null, 'pt'), 'Assistente IA');
  assert.equal(companyAiName(undefined, 'en'), 'AI Assistant');
  assert.ok(!messageIdentity(bot, 'María', 'es').label.includes('KNJ'));
  // Unknown outbound is the company itself, not the AI and not KNJ.
  assert.equal(messageIdentity({direction: 'outbound', knjpro_origin: 'unknown',
    external_id: 'knjpro:3:10', company_name: 'ZARKO CRM'}, 'María', 'es').label, 'ZARKO CRM');
});
