-- KNJ BOT CLOUD global vs company key (optional, disabled by default).
-- Idempotent. Apply manually after scripts/knjpro.sql,
-- scripts/knjpro-messaging.sql and scripts/knjpro-parity.sql; never run
-- automatically against production.
--
-- A global KNJ key can see every KNJ company, so the owner of a CRM company
-- can take any of them (e.g. Barão/bot 4 instead of Mathias/bot 3) from
-- Configuración -> Conexiones -> KNJ. Isolation stays by the saved row:
-- each CRM company operates only the KNJ company/bot/instance its owner
-- saved, and a bot/instance already claimed by another CRM company cannot
-- be taken over. This script only adds scope metadata + an audit trail of
-- who configured which KNJ company/bot and when. The token itself is never
-- stored here (it stays AES-256-GCM encrypted in crm_knjpro_settings).
-- The CRM code degrades gracefully until this is applied (saves still work,
-- the panel just cannot show the audit line yet).
BEGIN;

ALTER TABLE public.crm_knjpro_settings
  ADD COLUMN IF NOT EXISTS key_scope text
    CHECK (key_scope IS NULL OR key_scope IN ('global', 'company', 'unknown')),
  ADD COLUMN IF NOT EXISTS knj_company_name text,
  ADD COLUMN IF NOT EXISTS bot_name text,
  ADD COLUMN IF NOT EXISTS configured_by uuid REFERENCES public.users(id),
  ADD COLUMN IF NOT EXISTS configured_at timestamptz;

CREATE TABLE IF NOT EXISTS public.crm_knjpro_config_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  configured_by uuid REFERENCES public.users(id),
  knj_company_id bigint,
  bot_id bigint,
  instance_id bigint,
  knj_company_name text,
  bot_name text,
  key_scope text CHECK (key_scope IS NULL OR key_scope IN ('global', 'company', 'unknown')),
  visible_company_count integer NOT NULL DEFAULT 0,
  enabled boolean NOT NULL DEFAULT false,
  token_replaced boolean NOT NULL DEFAULT false,
  previous_knj_company_id bigint,
  previous_bot_id bigint,
  previous_instance_id bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_knjpro_config_audit_company
  ON public.crm_knjpro_config_audit(company_id, created_at DESC);

-- One CRM company per KNJ bot as well as per instance (the instance index
-- already exists in scripts/knjpro-messaging.sql), so two CRM companies can
-- never operate the same KNJ bot even before an instance is picked.
CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_knjpro_settings_bot
  ON public.crm_knjpro_settings(bot_id) WHERE bot_id IS NOT NULL;

COMMIT;
