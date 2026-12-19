-- Repair KNJ messages stored with the wrong direction before the in/out fix
-- (KNJ sends direction 'in'|'out'; older CRM code only recognised
-- 'outbound', so history sync saved bot/human replies as inbound).
-- Idempotent; only touches KNJ rows. Run in the CRM Zarko database.
UPDATE public.messages
SET direction = 'outbound'
WHERE external_id LIKE 'knjpro:%'
  AND direction <> 'outbound'
  AND knjpro_origin IN ('bot', 'human', 'ai', 'followup');

UPDATE public.messages
SET direction = 'inbound'
WHERE external_id LIKE 'knjpro:%'
  AND direction <> 'inbound'
  AND knjpro_origin = 'contact';
