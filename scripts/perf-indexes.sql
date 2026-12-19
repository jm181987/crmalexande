-- CRM hang fix: indexes for the polling/list hot paths.
-- Idempotent; run once in the CRM Zarko database (same as knjpro.sql).
-- Without messages(created_at), the 20 s global incoming poll seq-scans
-- the whole messages table per user/tab; without conversations
-- (company_id, updated_at), every list refresh sorts the company inbox.
BEGIN;

CREATE INDEX IF NOT EXISTS idx_messages_created_at
  ON public.messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON public.messages(conversation_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_company_updated
  ON public.conversations(company_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_company_assignee_updated
  ON public.conversations(company_id, assignee_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_contacts_company_created
  ON public.contacts(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_opportunities_company_created_active
  ON public.opportunities(company_id, created_at DESC) WHERE deleted_at IS NULL;
DO $$
BEGIN
  IF to_regclass('public.crm_assignment_events') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_crm_assignment_events_company_created_perf
      ON public.crm_assignment_events(company_id, created_at DESC);
  END IF;
END $$;

COMMIT;
