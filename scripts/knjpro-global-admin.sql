-- KNJ BOT CLOUD configuration by a global (platform) admin in support mode.
-- Idempotent. Apply manually in the CRM Zarko database after
-- scripts/knjpro-global-key.sql; never run automatically against production.
--
-- Permission itself lives in code + crm_platform_admins: the company owner
-- or a verified global admin in support mode on the active company may
-- configure KNJ (manager/agent and unverified support sessions get 403).
-- This script only adds clear audit metadata: who configured, in which
-- actor mode (owner vs global_admin_support), from which home company, and
-- for which action (config_save / webhook_register / webhook_delete /
-- provider_select). The token is never stored here.
-- The CRM code degrades gracefully until this is applied (configuration
-- still works; audit rows just lack the actor-mode columns).
BEGIN;

ALTER TABLE public.crm_knjpro_settings
  ADD COLUMN IF NOT EXISTS configured_actor_mode text
    CHECK (configured_actor_mode IS NULL OR configured_actor_mode IN ('owner', 'global_admin_support'));

ALTER TABLE public.crm_knjpro_config_audit
  ADD COLUMN IF NOT EXISTS action text NOT NULL DEFAULT 'config_save'
    CHECK (action IN ('config_save', 'webhook_register', 'webhook_delete', 'provider_select')),
  ADD COLUMN IF NOT EXISTS actor_mode text
    CHECK (actor_mode IS NULL OR actor_mode IN ('owner', 'global_admin_support')),
  ADD COLUMN IF NOT EXISTS actor_home_company_id uuid REFERENCES public.companies(id),
  ADD COLUMN IF NOT EXISTS provider text
    CHECK (provider IS NULL OR provider IN ('evolution', 'builderbot', 'knjpro'));

CREATE INDEX IF NOT EXISTS idx_crm_knjpro_config_audit_actor
  ON public.crm_knjpro_config_audit(actor_mode, created_at DESC);

COMMIT;
