import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  KNJ_APPOINTMENT_EVENTS, isKnjAppointmentEvent, mapKnjAppointment,
  mapKnjAppointmentStatus, shouldPush, buildKnjAppointmentPayload,
  validateKnjAppointmentSync
} from '../server/agenda-sync.js';
import {
  KNJ_WEBHOOK_EVENTS, validateWebhookConfig, normalizeKnjproWebhook,
  createKnjproClient
} from '../server/knjpro.js';
import {storeKnjAppointment, syncCrmAppointmentToKnj} from '../server/knjpro-messaging.js';

const src = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const payload = (over = {}) => ({
  event: 'appointment.created', instance_id: '3', company_id: '2',
  appointment: {
    id: 'knj-123', customer: 'María Pérez', phone: '+598 99 123 456',
    service: 'Corte', person: 'Mathias', channel: 'whatsapp',
    start_at: '2026-12-23T14:00:00.000Z', end_at: '2026-12-23T14:30:00.000Z',
    status: 'confirmada', ...over
  }
});

test('appointment events are accepted in the webhook subscription', () => {
  assert.deepEqual(KNJ_APPOINTMENT_EVENTS,
    ['appointment.created', 'appointment.updated', 'appointment.cancelled']);
  for (const event of KNJ_APPOINTMENT_EVENTS) {
    assert.ok(KNJ_WEBHOOK_EVENTS.includes(event), event);
    assert.ok(isKnjAppointmentEvent(event));
  }
  const wh = validateWebhookConfig({
    url: 'https://crm.example.com/api/webhooks/knjpro', secret: 's'.repeat(32),
    events: [...KNJ_APPOINTMENT_EVENTS]
  });
  assert.deepEqual(wh.events, KNJ_APPOINTMENT_EVENTS);
  // Appointment events are not messages: the message normalizer ignores them.
  assert.equal(normalizeKnjproWebhook(payload()), null);
});

test('mapKnjAppointment maps title, status and identity', () => {
  const mapped = mapKnjAppointment(payload());
  assert.equal(mapped.source, 'knj');
  assert.equal(mapped.external_id, 'knj-123');
  assert.equal(mapped.title, 'Corte · María Pérez');
  assert.equal(mapped.status, 'scheduled');
  assert.equal(mapped.person, 'Mathias');
  assert.equal(mapped.phone, '59899123456');
  assert.equal(mapped.start_at, '2026-12-23T14:00:00.000Z');
  assert.equal(mapKnjAppointment(payload({status: 'pendiente'})).status, 'pending');
  assert.equal(mapKnjAppointment(payload({status: 'cancelada'})).status, 'cancelled');
  assert.equal(mapKnjAppointmentStatus(undefined, 'appointment.created'), 'pending');
  const cancelled = mapKnjAppointment({...payload({status: 'confirmada'}),
    event: 'appointment.cancelled'});
  assert.equal(cancelled.status, 'cancelled');
});

test('mapKnjAppointment rejects invalid payloads without inventing bookings', () => {
  assert.equal(mapKnjAppointment(null), null);
  assert.equal(mapKnjAppointment({event: 'message.received', appointment: {}}), null);
  assert.equal(mapKnjAppointment(payload({id: ''})), null);
  assert.equal(mapKnjAppointment(payload({id: '../evil'})), null);
  assert.equal(mapKnjAppointment(payload({start_at: 'nope'})), null);
  assert.equal(mapKnjAppointment(payload({
    start_at: '2026-12-23T15:00:00.000Z', end_at: '2026-12-23T14:00:00.000Z'})), null);
  assert.equal(mapKnjAppointment(payload({status: 'reprogramada'})), null);
  // A LID is never a phone; title falls back to whichever part exists.
  const lid = mapKnjAppointment(payload({phone: '123456789@lid', customer: ''}));
  assert.equal(lid.phone, null);
  assert.equal(lid.title, 'Corte');
});

test('shouldPush is the anti-loop gate', () => {
  const cfg = {enabled: true, bot_id: '3', instance_id: '3', token: 'x'};
  assert.equal(shouldPush({source: 'crm'}, cfg), true);
  assert.equal(shouldPush({}, cfg), true); // pre-SQL rows have no source
  assert.equal(shouldPush({source: 'knj'}, cfg), false);
  assert.equal(shouldPush({source: 'crm'}, null), false);
  assert.equal(shouldPush({source: 'crm'}, {enabled: false, bot_id: '3'}), false);
  assert.equal(shouldPush({source: 'crm'}, {enabled: true}), false);
  assert.equal(shouldPush(null, cfg), false);
});

test('buildKnjAppointmentPayload shapes the CRM -> KNJ body', () => {
  const row = {
    id: 'crm-1', title: 'Consulta', contact_name: 'Ana', contact_phone: '+59899111222',
    owner_name: 'Mathias', start_at: new Date('2026-12-23T14:00:00Z'),
    end_at: '2026-12-23T14:30:00.000Z', status: 'scheduled'
  };
  assert.deepEqual(buildKnjAppointmentPayload(row), {
    customer: 'Ana', phone: '59899111222', service: 'Consulta', person: 'Mathias',
    start_at: '2026-12-23T14:00:00.000Z', end_at: '2026-12-23T14:30:00.000Z',
    status: 'scheduled'
  });
  assert.equal(buildKnjAppointmentPayload(row, {cancelled: true}).status, 'cancelled');
  assert.equal(buildKnjAppointmentPayload({...row, contact_name: null}).customer, 'Consulta');
  assert.throws(() => buildKnjAppointmentPayload({...row, title: ' '}));
  assert.throws(() => validateKnjAppointmentSync({...buildKnjAppointmentPayload(row),
    status: 'pending'}));
});

test('client syncAppointment/deleteAppointment PUT the agenda endpoint', async () => {
  const calls = [];
  const client = createKnjproClient({
    token: 'a'.repeat(64),
    fetchImpl: async (url, options) => {
      calls.push([url, options.method, JSON.parse(options.body)]);
      return new Response(JSON.stringify({data: {ok: true}}));
    }
  });
  const body = {customer: 'Ana', phone: '59899111222', service: 'Consulta',
    person: 'Mathias', start_at: '2026-12-23T14:00:00.000Z',
    end_at: '2026-12-23T14:30:00.000Z', status: 'scheduled'};
  await client.syncAppointment('3', 'crm-uuid-1', body);
  await client.deleteAppointment('3', 'crm-uuid-1', body);
  assert.equal(calls[0][0],
    'https://bots.knjpro.site/api/v1/admin/instances/3/appointments/crm-uuid-1');
  assert.equal(calls[0][1], 'PUT');
  assert.equal(calls[0][2].status, 'scheduled');
  assert.equal(calls[1][1], 'PUT'); // delete pushes cancelled, never HTTP DELETE
  assert.equal(calls[1][2].status, 'cancelled');
  assert.throws(() => client.syncAppointment('3', '../x', body));
});

test('storeKnjAppointment upserts idempotently with owner/contact match', async () => {
  const queries = [];
  const queryFn = async (sql, args) => {
    queries.push([sql, args]);
    if (/FROM users/.test(sql)) return {rowCount: 1, rows: [{id: 'user-1'}]};
    if (/FROM contacts/.test(sql)) return {rowCount: 1, rows: [{id: 'contact-1'}]};
    return {rowCount: 1, rows: [{id: 'appt-1'}]};
  };
  const result = await storeKnjAppointment('company-1', payload(), queryFn);
  assert.deepEqual(result, {synced: true, id: 'appt-1', status: 'scheduled'});
  const [sql, args] = queries.at(-1);
  assert.match(sql, /INSERT INTO appointments/);
  assert.match(sql, /'knj'/);
  assert.match(sql, /ON CONFLICT \(company_id,source,external_id\) WHERE external_id IS NOT NULL/);
  assert.deepEqual(args.slice(0, 3), ['company-1', 'contact-1', 'user-1']);
  assert.equal(args[7], 'knj-123');
  // Exact-name owner match is scoped to active users of the same company;
  // contact lookup never creates a contact.
  assert.match(queries[0][0], /company_id=\$1 AND is_active=true AND name=\$2/);
  assert.ok(!queries.some(([q]) => /INSERT INTO contacts/.test(q)));
  // Invalid payload: acknowledged without touching the DB.
  assert.deepEqual(await storeKnjAppointment('company-1', {event: 'appointment.created'},
    async () => assert.fail('no query expected')), {synced: false});
});

test('syncCrmAppointmentToKnj skips knj rows and reports push failures', async () => {
  const cfg = {enabled: true, bot_id: '3', instance_id: '3', token: 'a'.repeat(64)};
  process.env.KNJPRO_ENABLED = 'true';
  try {
    const row = {id: 'crm-1', source: 'crm', title: 'Consulta', contact_name: 'Ana',
      contact_phone: '59899111222', owner_name: 'Mathias',
      start_at: '2026-12-23T14:00:00.000Z', end_at: '2026-12-23T14:30:00.000Z'};
    const calls = [];
    const client = {syncAppointment: async (...a) => calls.push(a),
      deleteAppointment: async (...a) => calls.push(a)};
    assert.deepEqual(await syncCrmAppointmentToKnj('c1', {...row, source: 'knj'},
      {cfg, client}), {sync: 'skipped'});
    assert.equal(calls.length, 0); // anti-loop: nothing pushed back
    assert.deepEqual(await syncCrmAppointmentToKnj('c1', row, {cfg, client}),
      {sync: 'synced'});
    assert.equal(calls[0][0], '3');
    assert.equal(calls[0][1], 'crm-1');
    assert.equal(calls[0][2].customer, 'Ana');
    const failing = {syncAppointment: async () => { throw new Error('HTTP 500'); }};
    assert.deepEqual(await syncCrmAppointmentToKnj('c1', row, {cfg, client: failing}),
      {sync: 'failed'}); // appointment stays saved; failure is reported
  } finally {
    delete process.env.KNJPRO_ENABLED;
  }
});

test('schema migration is idempotent and routes wire the sync', () => {
  const sql = src('scripts/agenda-sync-knj.sql');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'crm'/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS external_id text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS[\s\S]*\(company_id, source, external_id\)[\s\S]*WHERE external_id IS NOT NULL/);
  const index = src('server/index.js');
  // Bot 'pending' appointments block the CRM calendar like 'scheduled'.
  assert.equal(index.match(/status IN \('scheduled','pending'\)/g).length, 2);
  assert.match(index, /syncCrmAppointmentToKnj\(req\.user\.company_id,result\.rows\[0\]\)/);
  assert.match(index, /syncCrmAppointmentToKnj\(req\.user\.company_id,existing\.rows\[0\],\{cancelled:true\}\)/);
  assert.match(index, /sync:agendaSync\.sync/);
  const messaging = src('server/knjpro-messaging.js');
  assert.match(messaging, /isKnjAppointmentEvent\(payload\?\.event/);
  assert.match(messaging, /res\.status\(200\)\.json\(\{received: true, synced: result\.synced\}\)/);
  // No polling was added for agenda sync.
  assert.ok(!/setInterval/.test(src('server/agenda-sync.js')));
});
