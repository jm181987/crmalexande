-- KNJ BOT CLOUD messaging provider (optional, disabled by default).
-- Idempotent. Apply manually after scripts/knjpro.sql; never run
-- automatically against production. The webhook secret is stored
-- AES-256-GCM encrypted by the backend (KNJPRO_ENCRYPTION_KEY), like the
-- API token. Enabling also requires KNJPRO_ENABLED=true in the environment.
BEGIN;

-- Webhook registration for the KNJ instance of each company.
ALTER TABLE public.crm_knjpro_settings
  ADD COLUMN IF NOT EXISTS webhook_url text,
  ADD COLUMN IF NOT EXISTS webhook_secret_encrypted text;

-- One company per KNJ instance, so the inbound webhook can resolve the
-- tenant by instance_id. Partial: companies without an instance are exempt.
CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_knjpro_settings_instance
  ON public.crm_knjpro_settings(instance_id) WHERE instance_id IS NOT NULL;

-- Allow 'knjpro' as the selected outbound WhatsApp provider. Existing
-- tenants keep their current provider (default 'evolution').
ALTER TABLE public.crm_whatsapp_provider_settings
  DROP CONSTRAINT IF EXISTS crm_whatsapp_provider_settings_provider_check;
ALTER TABLE public.crm_whatsapp_provider_settings
  ADD CONSTRAINT crm_whatsapp_provider_settings_provider_check
  CHECK (provider IN ('evolution', 'builderbot', 'knjpro'));

-- Delivery status reported by provider webhooks (e.g. KNJ message.status).
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS delivery_status text;

COMMIT;
