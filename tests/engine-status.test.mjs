import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  automationEngineStatus, appointmentRemindersEngineStatus
} from '../server/engine-status.js';
import {getFollowupSettings} from '../server/followup-automation.js';

const src = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const COMPANY = '11111111-1111-4111-8111-111111111111';

// Blind spot: the panel let owners enable reminders while the engine was
// off in Coolify, and nothing said so. Status now travels in existing
// responses (booleans only, no env values, no new polling).

test('automation engine is off unless both variables are true', () => {
  assert.deepEqual(automationEngineStatus({}),
    {enabled: false, scheduler_enabled: false, interval_minutes: 15,
      running: false});
  assert.equal(automationEngineStatus(
    {CRM_AUTOMATIONS_ENABLED: 'true'}).running, false);
  assert.equal(automationEngineStatus(
    {CRM_AUTOMATIONS_SCHEDULER: 'true'}).running, false);
  const on = automationEngineStatus({CRM_AUTOMATIONS_ENABLED: 'true',
    CRM_AUTOMATIONS_SCHEDULER: 'true',
    CRM_AUTOMATIONS_INTERVAL_MINUTES: '30'});
  assert.deepEqual(on, {enabled: true, scheduler_enabled: true,
    interval_minutes: 30, running: true});
  // Invalid interval: scheduler refuses to start, status must say so.
  const bad = automationEngineStatus({CRM_AUTOMATIONS_ENABLED: 'true',
    CRM_AUTOMATIONS_SCHEDULER: 'true',
    CRM_AUTOMATIONS_INTERVAL_MINUTES: '2'});
  assert.equal(bad.interval_minutes, null);
  assert.equal(bad.running, false);
});

test('appointment reminders engine status', () => {
  assert.deepEqual(appointmentRemindersEngineStatus({}),
    {enabled: false, running: false});
  assert.deepEqual(appointmentRemindersEngineStatus(
    {CRM_APPOINTMENT_REMINDERS_ENABLED: 'true'}),
    {enabled: true, running: true});
});

test('followup-settings exposes engine state on read', async () => {
  const before = {...process.env};
  try {
    delete process.env.CRM_AUTOMATIONS_ENABLED;
    delete process.env.CRM_AUTOMATIONS_SCHEDULER;
    const queryFn = async () =>
      ({rows: [{enabled: true, config: {days: 3}}], rowCount: 1});
    const off = await getFollowupSettings(COMPANY, queryFn);
    assert.equal(off.enabled, true);
    assert.equal(off.engine.running, false);
    process.env.CRM_AUTOMATIONS_ENABLED = 'true';
    process.env.CRM_AUTOMATIONS_SCHEDULER = 'true';
    const on = await getFollowupSettings(COMPANY, queryFn);
    assert.equal(on.engine.running, true);
  } finally {
    process.env = before;
  }
});

test('automation-rules and appointments expose engine warnings', () => {
  const modules = src('server/modules.js');
  assert.match(modules, /automationEngineStatus\(\)/);
  assert.match(modules, /res\.json\(\{rules:x\.rows,engine\}\)/);
  const index = src('server/index.js');
  assert.match(index, /reminders_warning:'internal_reminders_engine_disabled'/);
  assert.match(index, /engine:appointmentRemindersEngineStatus\(\)/);
  // Client reminders keep the existing visible 503 when engine is off.
  assert.match(index,
    /CRM_APPOINTMENT_REMINDERS_ENABLED!=='true'\)return res\.status\(503\)/);
});

test('UI warns in followup panel, automations and calendar (es/pt/en)', () => {
  const main = src('src/main.jsx');
  assert.match(main, /followup\.engine&&!followup\.engine\.running/);
  assert.match(main, /CRM_AUTOMATIONS_ENABLED=true/);
  assert.match(main, /result\?\.reminders_warning/);
  assert.match(main, /CRM_APPOINTMENT_REMINDERS_ENABLED/);
  const modules = src('src/modules.jsx');
  assert.match(modules, /engine&&!engine\.running/);
  assert.match(modules, /\['owner','manager'\]\.includes\(user\.role\)/);
  assert.match(modules, /data\?\.rules/);
});
