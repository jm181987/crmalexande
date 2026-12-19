-- Human takeover state per conversation. Run in the CRM Zarko database.
-- Idempotent. Until it runs, takeover still pauses the AI in the provider
-- tables; only the persisted attention label degrades.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS attention_mode text NOT NULL DEFAULT 'ai',
  ADD COLUMN IF NOT EXISTS attention_area text,
  ADD COLUMN IF NOT EXISTS attention_by uuid,
  ADD COLUMN IF NOT EXISTS attention_updated_at timestamptz;
DO $$ BEGIN
  ALTER TABLE public.conversations
    ADD CONSTRAINT conversations_attention_mode_check
    CHECK (attention_mode IN ('ai','human'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
