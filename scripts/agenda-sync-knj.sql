-- Agenda sync CRM Zarko <-> KNJ BOT CLOUD (sin doble reserva).
-- Idempotente. Jorge lo corre MANUAL en la base del CRM Zarko
-- antes/junto al deploy del código de agenda-sync; sin estas columnas
-- el webhook appointment.* de KNJ no puede guardar la cita (500 y KNJ
-- reintenta), mientras que el resto del CRM sigue funcionando.
--
-- source: 'crm' (creada en el CRM, se empuja a KNJ) | 'knj' (vino del
-- bot por webhook, nunca se empuja de vuelta: anti-loop).
-- external_id: id de la cita en KNJ cuando source='knj'.
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'crm',
  ADD COLUMN IF NOT EXISTS external_id text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Upsert idempotente del webhook KNJ: una fila por (empresa, origen,
-- id externo). Parcial: las citas del CRM (external_id NULL) no chocan.
CREATE UNIQUE INDEX IF NOT EXISTS appointments_company_source_external_id_key
  ON public.appointments (company_id, source, external_id)
  WHERE external_id IS NOT NULL;
