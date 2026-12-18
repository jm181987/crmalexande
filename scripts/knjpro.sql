-- KNJ BOT CLOUD administrative integration (optional, disabled by default).
-- Idempotent. Apply manually; never run automatically against production.
-- Token is stored AES-256-GCM encrypted by the backend (KNJPRO_ENCRYPTION_KEY).
BEGIN;
CREATE TABLE IF NOT EXISTS public.crm_knjpro_settings (
 company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
 knj_company_id bigint,
 bot_id bigint,
 instance_id bigint,
 api_token_encrypted text,
 enabled boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
