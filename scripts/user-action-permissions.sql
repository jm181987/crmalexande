-- Permisos granulares por usuario y acción (sobre la matriz CRUD por módulo).
-- Idempotente: seguro correrlo más de una vez.
-- Ejecutar en: base de datos del CRM Zarko (PostgreSQL de grupozarko.com.br).
-- La app también crea la tabla una vez en runtime al guardar permisos; este
-- script es el remedio exacto si el rol de la app no puede hacer DDL
-- (503 USER_ACTION_PERMISSIONS_SQL_PENDING en vez de guardar a medias).
-- Sin filas para un usuario aplican los defaults de su rol: nadie pierde
-- ni gana acceso por correr este script.
BEGIN;
CREATE TABLE IF NOT EXISTS public.crm_user_action_permissions (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  permission_key text NOT NULL,
  allowed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id, permission_key)
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'crm_user_action_permissions_key_check'
  ) THEN
    ALTER TABLE public.crm_user_action_permissions
      ADD CONSTRAINT crm_user_action_permissions_key_check CHECK (
        permission_key IN (
          'conversations.reply', 'conversations.ai_control',
          'conversations.assign', 'conversations.delete',
          'contacts.delete', 'contacts.lists_manage',
          'opportunities.move_stage', 'opportunities.bulk_create',
          'opportunities.pipelines_manage',
          'automation.manage', 'automation.followup_settings',
          'campaigns.send',
          'ai.configure', 'ai.knowledge_manage',
          'calendar.reminders_manage',
          'inventory.files_manage', 'inventory.waitlist_manage',
          'reports.export',
          'settings.company', 'settings.branding', 'settings.users',
          'settings.permissions', 'settings.areas', 'settings.bots',
          'settings.integrations', 'settings.credentials'
        )
      );
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS crm_user_action_permissions_user_idx
  ON public.crm_user_action_permissions (user_id);
CREATE OR REPLACE FUNCTION public.crm_check_user_action_permission_company()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = NEW.user_id AND company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'El usuario no pertenece a la empresa';
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS crm_user_action_permissions_company_check
  ON public.crm_user_action_permissions;
CREATE TRIGGER crm_user_action_permissions_company_check
  BEFORE INSERT OR UPDATE ON public.crm_user_action_permissions
  FOR EACH ROW EXECUTE FUNCTION public.crm_check_user_action_permission_company();
-- Auditoría de cambios de permisos (quién cambió a quién y cuándo).
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id bigserial PRIMARY KEY,
  company_id uuid REFERENCES public.companies(id),
  user_id uuid REFERENCES public.users(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  details jsonb DEFAULT '{}',
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_company_entity_idx
  ON public.audit_logs (company_id, entity_type, entity_id, created_at DESC);
COMMIT;
SELECT to_regclass('public.crm_user_action_permissions') AS tabla_creada;
