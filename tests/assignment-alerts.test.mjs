import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  enqueueAssignmentAlerts, informativeAssignmentAlerts, currentAssignmentAlert,
  snoozeAssignmentAlert, attendAssignmentAlert, requeueAssignmentAlertForMessage,
  assignmentConfidencePct, ASSIGNMENT_SNOOZE_MS,
} from '../src/assignment-alerts.js';
import { assignmentAlertScope, shapeAssignmentAlert } from '../server/assignment-alerts.js';

const ev = (id, conversation_id, assignee_id, extra = {}) => ({
  id, conversation_id, assignee_id, area: 'Bazar', confidence: 0.95,
  reason: 'Sector nombrado por el bot: Bazar', contact_name: 'Cliente',
  contact_phone: '59899000000', last_message: 'quiero una olla',
  created_at: '2026-12-19T12:00:00Z', ...extra,
});

test('assignment -> modal only for the assigned agent', () => {
  const queue = enqueueAssignmentAlerts([], [ev('e1', 'c1', 'agent-1')], 'agent-1');
  assert.equal(queue.length, 1);
  assert.equal(currentAssignmentAlert(queue).conversation_id, 'c1');
  // Another agent never gets it in their queue.
  assert.equal(enqueueAssignmentAlerts([], [ev('e1', 'c1', 'agent-1')], 'agent-2').length, 0);
});

test('owner gets informative notice, not a blocking modal', () => {
  const events = [ev('e1', 'c1', 'agent-1')];
  assert.equal(enqueueAssignmentAlerts([], events, 'owner-1').length, 0);
  assert.equal(informativeAssignmentAlerts(events, 'owner-1').length, 1);
  // Unless the owner is the assignee.
  assert.equal(enqueueAssignmentAlerts([], [ev('e2', 'c2', 'owner-1')], 'owner-1').length, 1);
  assert.equal(assignmentAlertScope({ role: 'agent' }), 'mine');
  assert.equal(assignmentAlertScope({ role: 'owner' }), 'company');
  assert.equal(assignmentAlertScope({ role: 'manager' }), 'company');
  const shaped = shapeAssignmentAlert(ev('e1', 'c1', 'agent-1'), 'owner-1');
  assert.equal(shaped.modal, false);
  assert.equal(shapeAssignmentAlert(ev('e1', 'c1', 'agent-1'), 'agent-1').modal, true);
});

test('several assignments queue one by one; attend opens/removes the right chat', () => {
  let queue = enqueueAssignmentAlerts([], [
    ev('e2', 'c2', 'agent-1', { created_at: '2026-12-19T12:01:00Z' }),
    ev('e1', 'c1', 'agent-1'),
  ], 'agent-1');
  assert.deepEqual(queue.map(x => x.conversation_id), ['c1', 'c2']);
  assert.equal(currentAssignmentAlert(queue).conversation_id, 'c1');
  queue = attendAssignmentAlert(queue, 'c1');
  assert.equal(currentAssignmentAlert(queue).conversation_id, 'c2');
  // Reassignment of the same chat replaces, never duplicates.
  queue = enqueueAssignmentAlerts(queue, [ev('e3', 'c2', 'agent-1')], 'agent-1');
  assert.equal(queue.length, 1);
});

test('snooze hides it, it reappears after 3 minutes or on a new customer message', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  let queue = enqueueAssignmentAlerts([], [ev('e1', 'c1', 'agent-1')], 'agent-1', now);
  queue = snoozeAssignmentAlert(queue, 'c1', now);
  assert.equal(currentAssignmentAlert(queue, now + 60_000), null);
  assert.equal(currentAssignmentAlert(queue, now + ASSIGNMENT_SNOOZE_MS).conversation_id, 'c1');
  const back = requeueAssignmentAlertForMessage(queue,
    { conversation_id: 'c1', assignee_id: 'agent-1', body: '¿sigue ahí?' }, 'agent-1');
  assert.equal(currentAssignmentAlert(back, now).last_message, '¿sigue ahí?');
  // A message for someone else's chat does not touch my queue.
  assert.equal(requeueAssignmentAlertForMessage(queue,
    { conversation_id: 'c1', assignee_id: 'agent-2', body: 'x' }, 'agent-1'), queue);
});

test('confidence percent and global mounting in the app shell', () => {
  assert.equal(assignmentConfidencePct({ confidence: 0.86 }), 86);
  assert.equal(assignmentConfidencePct({ confidence: null }), null);
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  // Mounted once in App (every screen), not inside Conversations.
  assert.equal(main.match(/<IncomingWhatsappNotifications/g).length, 1);
  assert.ok(main.indexOf('<IncomingWhatsappNotifications') < main.indexOf('function Conversations'));
  assert.match(main, /assign-alert-overlay/);
  assert.match(main, /\/takeover/); // Atender ahora takes over: AI pauses, human attends
  assert.match(main, /onOpen\(id\)/);
  assert.match(main, /openConversationId/);
  const server = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(server, /assignments_since/);
  assert.match(server, /crm_assignment_events/);
});
