import {query} from './db.js';
import {automationEngineStatus} from './engine-status.js';
// Internal tasks only: no customer messages are sent by automation.
//
// Live bug: «Seguimiento por falta de respuesta» returned Internal server
// error. Two causes, both fixed here:
//  1. The no-reply candidate query joined the `ranked` CTE on s.status,
//     but the CTE never selected status -> Postgres 42703 on every run.
//  2. GET/PUT /api/opportunities/followup-settings (and the Automatizaciones
//     rules routes) queried crm_automation_rules with no missing-schema
//     handling: a production database where scripts/modules.sql had not
//     been applied answered 42P01/42703, which the global handler turned
//     into a 500. Now the schema is repaired once (idempotent DDL, cached
//     per process, failures backed off) and, if DDL is not permitted,
//     reads degrade to defaults and writes answer 503 naming the exact
//     script to run in the CRM Zarko database — never a bare 500.

export const isMissingSchema = e => ['42P01', '42703'].includes(e?.code);

export const FOLLOWUP_SQL_HINT =
  'Falta correr scripts/followup-automation.sql en la base del CRM Zarko';

const CORE_DDL = [
  `CREATE TABLE IF NOT EXISTS crm_automation_rules(
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     company_id uuid NOT NULL REFERENCES companies(id),
     name text NOT NULL,
     trigger_event text NOT NULL DEFAULT 'manual',
     action_type text NOT NULL DEFAULT 'create_task',
     config jsonb NOT NULL DEFAULT '{}',
     enabled boolean NOT NULL DEFAULT false,
     created_at timestamptz NOT NULL DEFAULT now())`,
  'ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS company_id uuid',
  "ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT ''",
  "ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS trigger_event text NOT NULL DEFAULT 'manual'",
  "ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS action_type text NOT NULL DEFAULT 'create_task'",
  "ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}'",
  'ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false',
  'ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()',
  'CREATE INDEX IF NOT EXISTS idx_crm_automation_company ON crm_automation_rules(company_id)'
];

const FULL_DDL = [
  ...CORE_DDL,
  `CREATE TABLE IF NOT EXISTS crm_automation_executions(
     rule_id uuid NOT NULL REFERENCES crm_automation_rules(id) ON DELETE CASCADE,
     contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
     period_date date NOT NULL,
     task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY(rule_id,contact_id,period_date))`,
  'ALTER TABLE crm_automation_executions ADD COLUMN IF NOT EXISTS task_id uuid',
  'ALTER TABLE crm_automation_executions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_automation_executions_claim ON crm_automation_executions(rule_id,contact_id,period_date)',
  'ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS deleted_at timestamptz',
  "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}'"
];

// One repair attempt per process per scope; a failed attempt (e.g. DDL not
// permitted under RLS) backs off for a minute instead of hammering the DB
// on every request. Keyed by query function so tests stay isolated.
const ensureCache = new WeakMap();
export function ensureFollowupSchema(queryFn = query, {full = false} = {}) {
  let entry = ensureCache.get(queryFn);
  if (!entry) { entry = {}; ensureCache.set(queryFn, entry); }
  const key = full ? 'full' : 'core';
  const now = Date.now();
  if (entry[key]?.ok) return Promise.resolve(true);
  if (entry[key]?.failedAt && now - entry[key].failedAt < 60_000) {
    return Promise.resolve(false);
  }
  if (entry[key]?.promise) return entry[key].promise;
  const promise = (async () => {
    try {
      for (const sql of (full ? FULL_DDL : CORE_DDL)) await queryFn(sql);
      entry[key] = {ok: true};
      return true;
    } catch (e) {
      console.warn('[followup-automation] schema repair skipped:',
        e?.code || e?.message);
      entry[key] = {failedAt: Date.now()};
      return false;
    }
  })();
  entry[key] = {promise};
  return promise;
}

const settingsSql =
  "SELECT id,enabled,config FROM crm_automation_rules WHERE company_id=$1 AND trigger_event='opportunity_no_reply' AND action_type='create_task' ORDER BY created_at LIMIT 1";

export async function getFollowupSettings(companyId, queryFn = query) {
  try {
    const r = await queryFn(settingsSql, [companyId]);
    return {enabled: r.rows[0]?.enabled === true,
      days: Number(r.rows[0]?.config?.days) || 3,
      engine: automationEngineStatus()};
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  if (await ensureFollowupSchema(queryFn)) {
    try {
      const r = await queryFn(settingsSql, [companyId]);
      return {enabled: r.rows[0]?.enabled === true,
        days: Number(r.rows[0]?.config?.days) || 3,
        engine: automationEngineStatus()};
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
    }
  }
  // Degrade, never 500: panel shows defaults and the exact remedy.
  return {enabled: false, days: 3, schema_missing: true,
    error: FOLLOWUP_SQL_HINT, engine: automationEngineStatus()};
}

export async function saveFollowupSettings(companyId, {days, enabled},
    queryFn = query) {
  const attempt = async () => {
    const current = await queryFn(
      "SELECT id FROM crm_automation_rules WHERE company_id=$1 AND trigger_event='opportunity_no_reply' AND action_type='create_task' ORDER BY created_at LIMIT 1",
      [companyId]);
    if (current.rowCount) {
      await queryFn(
        "UPDATE crm_automation_rules SET enabled=$3,config=jsonb_build_object('days',$4) WHERE id=$1 AND company_id=$2",
        [current.rows[0].id, companyId, enabled, days]);
    } else {
      await queryFn(
        "INSERT INTO crm_automation_rules(company_id,name,trigger_event,action_type,config,enabled) VALUES($1,'Seguimiento de oportunidades sin respuesta','opportunity_no_reply','create_task',jsonb_build_object('days',$2),$3)",
        [companyId, days, enabled]);
    }
    return {enabled, days, engine: automationEngineStatus()};
  };
  try {
    return await attempt();
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  if (await ensureFollowupSchema(queryFn)) {
    try {
      return await attempt();
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
    }
  }
  throw Object.assign(new Error(FOLLOWUP_SQL_HINT),
    {status: 503, code: 'FOLLOWUP_SQL_PENDING'});
}

async function createTaskForRule(rule, contact, title, queryFn) {
  const claim = await queryFn(
    'INSERT INTO crm_automation_executions(rule_id,contact_id,period_date) VALUES($1,$2,current_date) ON CONFLICT DO NOTHING RETURNING rule_id',
    [rule.id, contact.id]);
  if (!claim.rowCount) return false;
  try {
    const task = await queryFn(
      'INSERT INTO tasks(company_id,contact_id,owner_id,title,due_at) VALUES($1,$2,$3,$4,now()) RETURNING id',
      [rule.company_id, contact.id, contact.owner_id, title]);
    await queryFn(
      'UPDATE crm_automation_executions SET task_id=$3 WHERE rule_id=$1 AND contact_id=$2 AND period_date=current_date',
      [rule.id, contact.id, task.rows[0].id]);
    return true;
  } catch (err) {
    await queryFn(
      'DELETE FROM crm_automation_executions WHERE rule_id=$1 AND contact_id=$2 AND period_date=current_date AND task_id IS NULL',
      [rule.id, contact.id]).catch(() => {});
    throw err;
  }
}

export async function runFollowupAutomations({limit = 50, queryFn = query} = {}) {
  if (process.env.CRM_AUTOMATIONS_ENABLED !== 'true') {
    return {disabled: true, created: 0};
  }
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
  const loadRules = async () => {
    const rules = await queryFn(
      "SELECT id,company_id,name,config FROM crm_automation_rules WHERE enabled=true AND trigger_event IN ('contact_inactive','opportunity_status') AND action_type='create_task' ORDER BY created_at LIMIT 100");
    const noReplyRules = await queryFn(
      "SELECT id,company_id,name,config FROM crm_automation_rules WHERE enabled=true AND trigger_event='opportunity_no_reply' AND action_type='create_task' ORDER BY created_at LIMIT 100");
    return {rules, noReplyRules};
  };
  let loaded;
  try {
    loaded = await loadRules();
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    if (!(await ensureFollowupSchema(queryFn, {full: true}))) {
      return {created: 0, rules: 0, schema_missing: true,
        error: FOLLOWUP_SQL_HINT};
    }
    try {
      loaded = await loadRules();
    } catch (e2) {
      if (!isMissingSchema(e2)) throw e2;
      return {created: 0, rules: 0, schema_missing: true,
        error: FOLLOWUP_SQL_HINT};
    }
  }
  const {rules, noReplyRules} = loaded;
  let created = 0, schemaMissing = false;
  // First three open Kanban stages only. A follow-up is due when the most
  // recent customer-visible message is outbound and unanswered within N days.
  for (const rule of noReplyRules.rows) {
    const days = Number(rule.config?.days);
    if (!Number.isInteger(days) || days < 1 || days > 30) continue;
    let candidates;
    try {
      candidates = await queryFn(`WITH ranked AS (
    SELECT s.id,s.pipeline_id,s.status,row_number() OVER(PARTITION BY s.pipeline_id ORDER BY s.position,s.id) AS rank
    FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE p.company_id=$1
   ), last_messages AS (
    SELECT v.contact_id,m.direction,m.created_at,
      row_number() OVER(PARTITION BY v.contact_id ORDER BY m.created_at DESC,m.id DESC) AS rn
    FROM conversations v JOIN messages m ON m.conversation_id=v.id
    WHERE v.company_id=$1 AND v.channel='whatsapp' AND m.direction IN ('inbound','outbound')
   )
   SELECT DISTINCT ON (c.id) c.id,coalesce(o.owner_id,c.owner_id) AS owner_id
   FROM opportunities o JOIN ranked s ON s.id=o.stage_id AND s.pipeline_id=o.pipeline_id AND s.rank<=3 AND s.status='open'
   JOIN contacts c ON c.id=o.contact_id AND c.company_id=o.company_id
   JOIN last_messages lm ON lm.contact_id=c.id AND lm.rn=1
   WHERE o.company_id=$1 AND o.deleted_at IS NULL AND o.status='open'
     AND lm.direction='outbound' AND lm.created_at<=now()-($2::int*interval '1 day')
     AND coalesce(o.owner_id,c.owner_id) IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM crm_automation_executions x JOIN tasks t ON t.id=x.task_id WHERE x.rule_id=$3 AND x.contact_id=c.id AND t.completed=false)
     AND NOT EXISTS (SELECT 1 FROM crm_automation_executions x WHERE x.rule_id=$3 AND x.contact_id=c.id AND x.period_date=current_date)
   ORDER BY c.id,o.created_at DESC LIMIT $4`,
      [rule.company_id, days, rule.id, safeLimit]);
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
      schemaMissing = true;
      continue;
    }
    for (const contact of candidates.rows) {
      try {
        if (await createTaskForRule(rule, contact,
          'Sin respuesta (' + days + ' días): ' +
            String(rule.name || 'Seguimiento').slice(0, 120), queryFn)) {
          created++;
        }
      } catch (e) {
        if (!isMissingSchema(e)) throw e;
        schemaMissing = true;
        break;
      }
    }
  }
  for (const rule of rules.rows) {
    const days = Number(rule.config?.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) continue;
    const status = rule.trigger_event === 'opportunity_status'
      ? rule.config?.status : null;
    if (status !== null &&
        !['open', 'won', 'lost', 'abandoned'].includes(status)) continue;
    const tag = typeof rule.config?.tag === 'string' &&
      rule.config.tag.length <= 100 ? rule.config.tag : null;
    let contacts;
    try {
      contacts = await queryFn(
        `SELECT c.id,c.owner_id FROM contacts c WHERE c.company_id=$1 AND c.owner_id IS NOT NULL
   AND ($3::text IS NULL OR $3=ANY(c.tags))
   AND ($6::text IS NOT NULL OR NOT EXISTS (SELECT 1 FROM messages m JOIN conversations v ON v.id=m.conversation_id WHERE v.contact_id=c.id AND v.company_id=c.company_id AND m.created_at > now()-($2::int * interval '1 day')))
   AND NOT EXISTS (SELECT 1 FROM crm_automation_executions x JOIN tasks t ON t.id=x.task_id WHERE x.rule_id=$4 AND x.contact_id=c.id AND t.completed=false)
   AND NOT EXISTS (SELECT 1 FROM crm_automation_executions x WHERE x.rule_id=$4 AND x.contact_id=c.id AND x.period_date=current_date)
   AND ($6::text IS NOT NULL OR c.created_at <= now()-($2::int * interval '1 day'))
   AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM opportunities o WHERE o.contact_id=c.id AND o.company_id=c.company_id AND o.status=$6 AND o.updated_at<=now()-($2::int * interval '1 day')))
   ORDER BY c.id LIMIT $5`,
        [rule.company_id, days, tag, rule.id, safeLimit, status]);
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
      schemaMissing = true;
      continue;
    }
    for (const contact of contacts.rows) {
      try {
        if (await createTaskForRule(rule, contact,
          'Seguimiento: ' + String(rule.name || 'Seguimiento').slice(0, 140),
          queryFn)) {
          created++;
        }
      } catch (e) {
        if (!isMissingSchema(e)) throw e;
        schemaMissing = true;
        break;
      }
    }
  }
  return {created, rules: rules.rowCount,
    ...(schemaMissing
      ? {schema_missing: true, error: FOLLOWUP_SQL_HINT} : {})};
}
