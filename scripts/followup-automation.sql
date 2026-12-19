-- Seguimiento por falta de respuesta / por inactividad (Automatizaciones).
-- Idempotent: safe to run more than once.
-- Run in: base de datos del CRM Zarko (PostgreSQL de grupozarko.com.br).
-- The app also repairs this schema once at runtime; this script is the
-- exact remedy when DDL is not permitted for the app role (503
-- FOLLOWUP_SQL_PENDING instead of Internal server error).
BEGIN;
CREATE TABLE IF NOT EXISTS crm_automation_rules(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL,
  trigger_event text NOT NULL DEFAULT 'manual',
  action_type text NOT NULL DEFAULT 'create_task',
  config jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS company_id uuid;
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT '';
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS trigger_event text NOT NULL DEFAULT 'manual';
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS action_type text NOT NULL DEFAULT 'create_task';
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}';
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false;
ALTER TABLE crm_automation_rules ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_crm_automation_company ON crm_automation_rules(company_id);
CREATE TABLE IF NOT EXISTS crm_automation_executions(
  rule_id uuid NOT NULL REFERENCES crm_automation_rules(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  period_date date NOT NULL,
  task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(rule_id,contact_id,period_date));
ALTER TABLE crm_automation_executions ADD COLUMN IF NOT EXISTS task_id uuid;
ALTER TABLE crm_automation_executions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_automation_executions_claim
  ON crm_automation_executions(rule_id,contact_id,period_date);
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
COMMIT;
