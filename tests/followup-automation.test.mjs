import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  getFollowupSettings, saveFollowupSettings, runFollowupAutomations,
  ensureFollowupSchema
} from '../server/followup-automation.js';

const src = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const missing = (code = '42P01') =>
  Object.assign(new Error('relation "crm_automation_rules" does not exist'),
    {code});
const COMPANY = '11111111-1111-4111-8111-111111111111';

// Regression: «Seguimiento por falta de respuesta» = Internal server error.
// Cause 1: the no-reply CTE never selected stages.status but joined on it.
test('no-reply candidate query selects s.status in the ranked CTE', async () => {
  process.env.CRM_AUTOMATIONS_ENABLED = 'true';
  const seen = [];
  const queryFn = async (sql, args) => {
    seen.push({sql, args});
    if (sql.includes("trigger_event IN ('contact_inactive'")) {
      return {rows: [], rowCount: 0};
    }
    if (sql.includes("trigger_event='opportunity_no_reply'") &&
        sql.includes('SELECT id,company_id')) {
      return {rows: [{id: 'r1', company_id: COMPANY, name: 'Sin respuesta',
        config: {days: 3}}], rowCount: 1};
    }
    if (sql.includes('WITH ranked AS')) {
      return {rows: [{id: 'c1', owner_id: 'u1'}], rowCount: 1};
    }
    if (sql.includes('INSERT INTO crm_automation_executions')) {
      return {rows: [{rule_id: 'r1'}], rowCount: 1};
    }
    if (sql.includes('INSERT INTO tasks')) {
      return {rows: [{id: 't1'}], rowCount: 1};
    }
    return {rows: [], rowCount: 1};
  };
  const result = await runFollowupAutomations({queryFn});
  assert.equal(result.created, 1);
  const candidate = seen.find(x => x.sql.includes('WITH ranked AS'));
  assert.match(candidate.sql,
    /SELECT s\.id,s\.pipeline_id,s\.status,row_number\(\)/);
  assert.match(candidate.sql, /s\.rank<=3 AND s\.status='open'/);
  // Company-scoped: Barão/Zarko never mix.
  assert.equal(candidate.args[0], COMPANY);
  const task = seen.find(x => x.sql.includes('INSERT INTO tasks'));
  assert.equal(task.args[0], COMPANY);
  assert.match(task.args[3], /Sin respuesta \(3 días\)/);
});

// Cause 2: missing crm_automation_rules table/columns -> bare 500.
test('settings read repairs missing schema once and retries', async () => {
  let selects = 0, ddl = 0;
  const queryFn = async sql => {
    if (/CREATE TABLE|ALTER TABLE|CREATE .*INDEX/.test(sql)) {
      ddl++;
      return {rows: [], rowCount: 0};
    }
    selects++;
    if (selects === 1) throw missing();
    return {rows: [{enabled: true, config: {days: 5}}], rowCount: 1};
  };
  const firstRead = await getFollowupSettings(COMPANY, queryFn);
  assert.equal(firstRead.enabled, true);
  assert.equal(firstRead.days, 5);
  assert.equal(typeof firstRead.engine.running, 'boolean');
  assert.ok(ddl > 0);
  // Repair is cached per process: no DDL on the next read.
  const before = ddl;
  const secondRead = await getFollowupSettings(COMPANY, queryFn);
  assert.equal(secondRead.enabled, true);
  assert.equal(secondRead.days, 5);
  assert.equal(ddl, before);
});

test('settings read degrades to defaults when DDL is not permitted', async () => {
  const queryFn = async sql => {
    if (/CREATE TABLE|ALTER TABLE|CREATE .*INDEX/.test(sql)) {
      throw Object.assign(new Error('permission denied'), {code: '42501'});
    }
    throw missing('42703');
  };
  const result = await getFollowupSettings(COMPANY, queryFn);
  assert.equal(result.enabled, false);
  assert.equal(result.days, 3);
  assert.equal(result.schema_missing, true);
  assert.match(result.error, /scripts\/followup-automation\.sql/);
  assert.match(result.error, /CRM Zarko/);
});

test('settings save answers 503 FOLLOWUP_SQL_PENDING, never 500', async () => {
  const queryFn = async sql => {
    if (/CREATE TABLE|ALTER TABLE|CREATE .*INDEX/.test(sql)) {
      throw Object.assign(new Error('permission denied'), {code: '42501'});
    }
    throw missing();
  };
  await assert.rejects(
    saveFollowupSettings(COMPANY, {days: 3, enabled: true}, queryFn),
    e => e.status === 503 && e.code === 'FOLLOWUP_SQL_PENDING' &&
      /followup-automation\.sql/.test(e.message));
});

test('settings save inserts company-scoped rule after repair', async () => {
  const seen = [];
  let repaired = false;
  const queryFn = async (sql, args) => {
    seen.push({sql, args});
    if (/CREATE TABLE|ALTER TABLE|CREATE .*INDEX/.test(sql)) {
      repaired = true;
      return {rows: [], rowCount: 0};
    }
    if (!repaired) throw missing();
    if (sql.startsWith('SELECT id FROM crm_automation_rules')) {
      return {rows: [], rowCount: 0};
    }
    return {rows: [], rowCount: 1};
  };
  const saved = await saveFollowupSettings(
    COMPANY, {days: 7, enabled: true}, queryFn);
  assert.equal(saved.enabled, true);
  assert.equal(saved.days, 7);
  assert.equal(typeof saved.engine.running, 'boolean');
  const insert = seen.find(x => x.sql.includes('INSERT INTO crm_automation_rules'));
  assert.equal(insert.args[0], COMPANY);
  assert.deepEqual(insert.args.slice(1), [7, true]);
});

test('automation run degrades instead of throwing on missing schema', async () => {
  process.env.CRM_AUTOMATIONS_ENABLED = 'true';
  const queryFn = async sql => {
    if (/CREATE TABLE|ALTER TABLE|CREATE .*INDEX/.test(sql)) {
      throw Object.assign(new Error('permission denied'), {code: '42501'});
    }
    throw missing();
  };
  const result = await runFollowupAutomations({queryFn});
  assert.equal(result.created, 0);
  assert.equal(result.schema_missing, true);
});

test('ensureFollowupSchema backs off after failure (no request excess)', async () => {
  let ddl = 0;
  const queryFn = async () => {
    ddl++;
    throw Object.assign(new Error('permission denied'), {code: '42501'});
  };
  assert.equal(await ensureFollowupSchema(queryFn), false);
  const afterFirst = ddl;
  assert.equal(await ensureFollowupSchema(queryFn), false);
  assert.equal(ddl, afterFirst);
});

test('routes degrade and SQL script is idempotent', () => {
  const index = src('server/index.js');
  assert.match(index, /getFollowupSettings\(req\.user\.company_id,query\)/);
  assert.match(index, /e\?\.status===503.*res\.status\(503\)/s);
  // PUT stays owner/manager only.
  assert.match(index,
    /app\.put\('\/api\/opportunities\/followup-settings',auth,manager/);
  const modules = src('server/modules.js');
  assert.match(modules, /automationQuery/);
  assert.match(modules, /status===503\)return res\.json\(\{rules:\[\],engine/);
  const sql = src('scripts/followup-automation.sql');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS crm_automation_rules/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS crm_automation_executions/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS deleted_at/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM/);
});
