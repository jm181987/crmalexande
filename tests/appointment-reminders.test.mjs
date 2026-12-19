import test from 'node:test';
import assert from 'node:assert/strict';
import {
  queueAppointmentReminders, queueInternalAppointmentReminders,
  dispatchAppointmentReminders, dispatchInternalAppointmentReminders,
  recoverStuckAppointmentReminders
} from '../server/appointment-reminders.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const inHours = h => new Date(Date.now() + h * 3600_000).toISOString();

test('internal reminders queue only future offsets, company-scoped',
  async () => {
    const inserts = [];
    const queryFn = async (sql, args) => {
      inserts.push({sql, args});
      return {rows: [], rowCount: 1};
    };
    // Starts in 2 h: 3 h offset already passed, 1 h and 10 min remain.
    await queueInternalAppointmentReminders(
      {id: 'a1', company_id: COMPANY, start_at: inHours(2)}, queryFn);
    assert.equal(inserts.length, 2);
    assert.deepEqual(inserts.map(x => x.args[2]), [60, 10]);
    assert.ok(inserts.every(x => x.args[0] === COMPANY &&
      x.sql.includes('crm_internal_appointment_reminders') &&
      x.sql.includes('ON CONFLICT(appointment_id,offset_minutes)')));
  });

test('client reminders require contact with valid opted-in phone',
  async () => {
    const inserts = [];
    const queryFn = async (sql, args) => {
      if (sql.startsWith('SELECT c.phone')) {
        return {rows: [{phone: '+59899123456'}], rowCount: 1};
      }
      inserts.push({sql, args});
      return {rows: [], rowCount: 1};
    };
    await queueAppointmentReminders(
      {id: 'a1', company_id: COMPANY, contact_id: 'c1',
        start_at: inHours(5)}, queryFn);
    assert.deepEqual(inserts.map(x => x.args[2]), [180, 60, 10]);

    const optedOut = async () => ({rows: [], rowCount: 0});
    await assert.rejects(queueAppointmentReminders(
      {id: 'a1', company_id: COMPANY, contact_id: 'c1',
        start_at: inHours(5)}, optedOut),
      /contact_unavailable_or_opted_out/);
  });

test('stuck sending reminders recover to pending or skipped, atomically',
  async () => {
    const seen = [];
    const queryFn = async sql => {
      seen.push(sql);
      // One recovered per table, none expired.
      return {rows: [], rowCount: sql.includes("status='pending'") ? 1 : 0};
    };
    const result = await recoverStuckAppointmentReminders(queryFn);
    assert.deepEqual(result, {recovered: 2, skipped: 0});
    assert.equal(seen.length, 4);
    for (const sql of seen) {
      assert.match(sql, /status='sending'/);
      // Company isolation travels through the appointment join.
      assert.match(sql, /a\.company_id=r\.company_id/);
    }
    const recover = seen.filter(sql => sql.includes("status='pending'"));
    assert.ok(recover.every(sql =>
      sql.includes("interval '5 minutes'") &&
      sql.includes("interval '30 minutes'") &&
      sql.includes("a.status='scheduled'")));
    const expire = seen.filter(sql => sql.includes("status='skipped'"));
    assert.ok(expire.every(sql => sql.includes("interval '35 minutes'")));
  });

test('dispatch recovers stuck rows before selecting pending ones',
  async () => {
    const before = process.env.CRM_APPOINTMENT_REMINDERS_ENABLED;
    process.env.CRM_APPOINTMENT_REMINDERS_ENABLED = 'true';
    try {
      const order = [];
      const queryFn = async sql => {
        if (sql.includes("status='pending',error_code='recovered")) {
          order.push('recover');
          return {rows: [], rowCount: 1};
        }
        if (sql.includes("r.status='pending' AND r.due_at<=now()")) {
          order.push('select');
          return {rows: [], rowCount: 0};
        }
        return {rows: [], rowCount: 0};
      };
      const client = await dispatchAppointmentReminders({queryFn});
      assert.equal(client.recovered, 2);
      assert.ok(order.indexOf('recover') < order.indexOf('select'));
      const internal = await dispatchInternalAppointmentReminders({queryFn});
      assert.equal(internal.recovered, 2);
    } finally {
      if (before === undefined) {
        delete process.env.CRM_APPOINTMENT_REMINDERS_ENABLED;
      } else {
        process.env.CRM_APPOINTMENT_REMINDERS_ENABLED = before;
      }
    }
  });

test('dispatch stays disabled without the env flag (no queries)',
  async () => {
    const before = process.env.CRM_APPOINTMENT_REMINDERS_ENABLED;
    delete process.env.CRM_APPOINTMENT_REMINDERS_ENABLED;
    try {
      let calls = 0;
      const queryFn = async () => { calls++; return {rows: [], rowCount: 0}; };
      assert.deepEqual(await dispatchAppointmentReminders({queryFn}),
        {disabled: true});
      assert.deepEqual(await dispatchInternalAppointmentReminders({queryFn}),
        {disabled: true});
      assert.equal(calls, 0);
    } finally {
      if (before !== undefined) {
        process.env.CRM_APPOINTMENT_REMINDERS_ENABLED = before;
      }
    }
  });
