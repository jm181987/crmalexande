-- KNJ BOT CLOUD full parity (optional, disabled by default).
-- Idempotent. Apply manually after scripts/knjpro.sql and
-- scripts/knjpro-messaging.sql; never run automatically against production.
-- The CRM code degrades gracefully until this is applied (AI pause state is
-- then only applied remotely, message origin is inferred, and the commercial
-- number falls back to KNJPRO_COMMERCIAL_PHONE / the KNJ instance phone).
BEGIN;

-- Per-conversation AI pause (human takeover) desired/applied state.
-- remote_applied=false means KNJ did not expose the pause endpoint yet when
-- the operator toggled it; the desired state is kept here.
CREATE TABLE IF NOT EXISTS public.crm_knjpro_contact_ai (
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 phone text NOT NULL,
 paused boolean NOT NULL,
 paused_until timestamptz,
 remote_applied boolean NOT NULL DEFAULT false,
 updated_by uuid REFERENCES public.users(id),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (company_id, phone)
);

-- Own commercial WhatsApp number, used for internal appointment reminders
-- when provider='knjpro' (Evolution resolved it from its instance).
ALTER TABLE public.crm_knjpro_settings
  ADD COLUMN IF NOT EXISTS commercial_phone text;

-- Who produced an outbound KNJ message: human | ai | followup | campaign |
-- reminder. Lets the CRM label bot replies distinctly from human replies.
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS knjpro_origin text;

-- Contact dedupe by normalized phone digits (formatting variants).
CREATE INDEX IF NOT EXISTS idx_contacts_company_phone_digits
  ON public.contacts(company_id, (regexp_replace(coalesce(phone,''),'[^0-9]','','g')));

COMMIT;
