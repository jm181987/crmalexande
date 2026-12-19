-- Global AI reactivation (>10 min customer waiting in human-paused or
-- queued chats; manual reactivation may transfer >=65% to an active
-- user-created area). Run in the CRM Zarko database. Idempotent.
-- Optional but recommended: without it the sweep falls back to a direct
-- candidate query (which tenant RLS, if activated, would scope to no
-- company) and the partial index below is missing. No new tables or
-- columns: state reuses conversations.attention_mode/assignment_*,
-- crm_assignment_events (modal) and an internal message notice.
BEGIN;

-- Candidate scan: open WhatsApp chats in human attention or queue.
CREATE INDEX IF NOT EXISTS idx_conversations_ai_reactivation
  ON public.conversations(status, attention_mode, assignee_id)
  WHERE channel = 'whatsapp';
-- Last inbound/outbound per conversation (also in perf-indexes.sql).
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON public.messages(conversation_id, created_at DESC, id DESC);

-- Cross-company candidate discovery for the minute sweep. SECURITY
-- DEFINER so tenant RLS cannot hide Barão/Zarko from the worker; it
-- returns only ids + pending-since, and the server re-checks every
-- rule per company (tenant context) before reactivating anything.
CREATE OR REPLACE FUNCTION public.crm_ai_reactivation_candidates(
  p_limit integer DEFAULT 25, p_idle_ms integer DEFAULT 600000)
RETURNS TABLE(conversation_id uuid, company_id uuid,
              last_inbound_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $fn$
  SELECT v.id, v.company_id, li.created_at
    FROM public.conversations v
    JOIN LATERAL (SELECT id, created_at FROM public.messages
                   WHERE conversation_id = v.id AND direction = 'inbound'
                   ORDER BY created_at DESC, id DESC LIMIT 1) li ON true
    LEFT JOIN LATERAL (SELECT direction, created_at FROM public.messages
                        WHERE conversation_id = v.id
                          AND direction IN ('inbound', 'outbound')
                        ORDER BY created_at DESC, id DESC LIMIT 1) lm ON true
   WHERE v.channel = 'whatsapp'
     AND (v.status IS NULL OR v.status = 'open')
     AND (v.attention_mode = 'human' OR v.assignee_id IS NULL)
     AND lm.direction = 'inbound'
     AND li.created_at < now() - (p_idle_ms * interval '1 millisecond')
     AND NOT EXISTS (SELECT 1 FROM public.messages n
                      WHERE n.conversation_id = v.id
                        AND n.direction = 'internal'
                        AND n.body LIKE '🤖 IA reactivada%'
                        AND n.created_at > li.created_at)
   ORDER BY li.created_at ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 25), 1), 50)
$fn$;
REVOKE ALL ON FUNCTION public.crm_ai_reactivation_candidates(integer, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crm_ai_reactivation_candidates(integer, integer)
  TO knj_crm_alexandre_crm_usr;

COMMIT;
