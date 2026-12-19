-- Agent-area routing: each user with role 'agent' represents an area
-- (Ventas, Soporte, Cobranzas, ...). The bot classifies each conversation
-- with per-company keyword rules (plus an optional KNJ bot signal) and
-- assigns it to the right agent, clearly identified in the inbox.
-- Idempotent. Run manually in the CRM Zarko database (the same database
-- where knjpro.sql / knjpro-parity.sql ran), never automatically.
-- Until this runs, the CRM degrades gracefully: routing is a no-op and
-- manual assignment / round robin keep working exactly as before.
BEGIN;

-- Area per agent: primary area + optional secondary areas.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS agent_area text,
  ADD COLUMN IF NOT EXISTS agent_secondary_areas text[] NOT NULL DEFAULT '{}';

-- Why a conversation belongs to its agent (shown as a badge in the inbox).
-- assignment_manual=true means a human chose the owner: automatic routing
-- never overrides it.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS assignment_area text,
  ADD COLUMN IF NOT EXISTS assignment_source text,
  ADD COLUMN IF NOT EXISTS assignment_reason text,
  ADD COLUMN IF NOT EXISTS assignment_confidence numeric(4,3),
  ADD COLUMN IF NOT EXISTS assignment_manual boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS assignment_updated_at timestamptz;

CREATE TABLE IF NOT EXISTS public.crm_agent_area_settings (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  min_confidence numeric(4,3) NOT NULL DEFAULT 0.650,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.crm_agent_area_rules (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  area_key text NOT NULL,
  area_name text NOT NULL,
  keywords text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, area_key)
);

CREATE TABLE IF NOT EXISTS public.crm_assignment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  assignee_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  area text,
  source text NOT NULL,
  reason text,
  confidence numeric(4,3),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_crm_assignment_events_company_created
  ON public.crm_assignment_events(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_company_agent_area
  ON public.users(company_id, agent_area) WHERE role='agent';

GRANT SELECT,INSERT,UPDATE,DELETE ON
  public.crm_agent_area_settings,
  public.crm_agent_area_rules,
  public.crm_assignment_events
TO knj_crm_alexandre_crm_usr;

-- Round Robin keeps working, but now stamps its source so area routing can
-- tell an automatic pick apart from a human-chosen owner (only the former
-- may be corrected or sent back to the general queue). Same behavior and
-- signature as scripts/crm_round_robin.sql; skipped if that table is absent.
DO $$
BEGIN
  IF to_regclass('public.crm_round_robin_settings') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.crm_assign_round_robin(p_company_id uuid,p_conversation_id uuid)
      RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $body$
      DECLARE v_enabled boolean;v_last uuid;v_next uuid;v_current uuid;
      BEGIN
       INSERT INTO public.crm_round_robin_settings(company_id) VALUES(p_company_id) ON CONFLICT DO NOTHING;
       SELECT enabled,last_assignee_id INTO v_enabled,v_last FROM public.crm_round_robin_settings WHERE company_id=p_company_id FOR UPDATE;
       IF NOT v_enabled THEN RETURN NULL; END IF;
       SELECT assignee_id INTO v_current FROM public.conversations WHERE id=p_conversation_id AND company_id=p_company_id FOR UPDATE;
       IF NOT FOUND OR v_current IS NOT NULL THEN RETURN v_current; END IF;
       SELECT id INTO v_next FROM public.users
       WHERE company_id=p_company_id AND role='agent' AND is_active=true AND (v_last IS NULL OR id>v_last)
       ORDER BY id LIMIT 1;
       IF v_next IS NULL THEN
        SELECT id INTO v_next FROM public.users WHERE company_id=p_company_id AND role='agent' AND is_active=true ORDER BY id LIMIT 1;
       END IF;
       IF v_next IS NULL THEN RETURN NULL; END IF;
       UPDATE public.conversations
          SET assignee_id=v_next,assignment_source='round_robin',
              assignment_reason='Distribución automática (round robin)',
              assignment_updated_at=now(),updated_at=now()
        WHERE id=p_conversation_id AND company_id=p_company_id AND assignee_id IS NULL
          AND assignment_manual=false;
       UPDATE public.crm_round_robin_settings SET last_assignee_id=v_next,updated_at=now() WHERE company_id=p_company_id;
       RETURN v_next;
      END;$body$
    $fn$;
  END IF;
END $$;

COMMIT;
