// Keep Contactos and Oportunidades in step with chats.
//
// A contact that arrives (or writes again) by WhatsApp — KNJ, BuilderBot,
// Evolution or Meta — must show up in Contactos with its responsible/area
// and latest activity, and must have exactly one open opportunity in the
// company's default pipeline owned by the chat responsible. Previously
// inbound handlers only created contact+conversation+message: no
// opportunity was ever created from a chat, contacts kept their creation
// order/owner, and both modules loaded once, so neither module reflected
// arriving contacts without a manual reload (and Oportunidades never did).
//
// One SQL statement does the whole sync: an advisory transaction lock per
// company+conversation serializes concurrent webhook deliveries, the
// contact is touched and re-owned by the assignee, the default pipeline
// and its default stages are created only when the company has none,
// and the open opportunity is updated in place instead of duplicated on
// every message. Everything is scoped by company_id (Barão/Zarko never
// mix); visibility stays with the existing contact/opportunity scopes
// (assigned agent sees his, owner/global admin see all).

const syncSql = areaExpr => `
WITH lock AS MATERIALIZED (
  SELECT pg_advisory_xact_lock(
    hashtextextended($1::text || ':' || $2::text, 0)) AS locked
),
conv AS MATERIALIZED (
  SELECT v.id AS conversation_id, v.contact_id, v.assignee_id,
         ${areaExpr} AS area
    FROM conversations v
    JOIN contacts c ON c.id = v.contact_id AND c.company_id = v.company_id
    CROSS JOIN lock
   WHERE v.id = $2 AND v.company_id = $1
),
contact_updated AS (
  UPDATE contacts c
     SET owner_id = COALESCE(conv.assignee_id, c.owner_id),
         source = COALESCE(NULLIF(c.source, ''), 'whatsapp'),
         custom_fields = COALESCE(c.custom_fields, '{}'::jsonb) ||
           jsonb_build_object('last_chat_at', now()::text) ||
           CASE WHEN conv.area IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('assignment_area', conv.area) END,
         updated_at = now()
    FROM conv
   WHERE c.id = conv.contact_id AND c.company_id = $1
  RETURNING c.id, c.name, c.owner_id
),
existing_pipe AS (
  SELECT p.id FROM pipelines p, conv
   WHERE p.company_id = $1
   ORDER BY p.created_at, p.id
   LIMIT 1
),
inserted_pipe AS (
  INSERT INTO pipelines(company_id, name)
  SELECT $1, 'Ventas' FROM conv
   WHERE NOT EXISTS (SELECT 1 FROM existing_pipe)
  RETURNING id
),
pipe AS (
  SELECT id FROM existing_pipe
  UNION ALL SELECT id FROM inserted_pipe
  LIMIT 1
),
existing_stage AS (
  SELECT s.id, s.status, s.position
    FROM stages s JOIN pipe ON pipe.id = s.pipeline_id
   WHERE s.status = 'open'
   ORDER BY s.position, s.id
   LIMIT 1
),
inserted_stages AS (
  INSERT INTO stages(pipeline_id, name, position, status)
  SELECT pipe.id, d.name,
         COALESCE((SELECT MAX(s2.position) FROM stages s2
                    WHERE s2.pipeline_id = pipe.id), -1)
           + row_number() OVER (ORDER BY d.ord),
         d.status
    FROM pipe
    CROSS JOIN (VALUES ('Novo Lead',0,'open'),('Qualificação',1,'open'),
      ('Proposta',2,'open'),('Vendido',3,'won'),('Perdido',4,'lost'))
      AS d(name, ord, status)
   WHERE NOT EXISTS (SELECT 1 FROM existing_stage)
     AND NOT EXISTS (SELECT 1 FROM stages s3
                      WHERE s3.pipeline_id = pipe.id
                        AND lower(s3.name) = lower(d.name))
  RETURNING id, status, position
),
stage AS (
  SELECT id, status, position FROM existing_stage
  UNION ALL
  SELECT id, status, position FROM inserted_stages WHERE status = 'open'
  ORDER BY position
  LIMIT 1
),
existing_opp AS (
  SELECT o.id
    FROM opportunities o, conv
   WHERE o.company_id = $1 AND o.contact_id = conv.contact_id
     AND o.status = 'open' AND o.deleted_at IS NULL
   ORDER BY o.updated_at DESC, o.created_at DESC
   LIMIT 1
),
updated_opp AS (
  UPDATE opportunities o
     SET owner_id = COALESCE(conv.assignee_id, o.owner_id),
         updated_at = now()
    FROM conv, existing_opp
   WHERE o.id = existing_opp.id AND o.company_id = $1
  RETURNING o.id, o.owner_id, o.pipeline_id, o.stage_id
),
inserted_opp AS (
  INSERT INTO opportunities(
    company_id, pipeline_id, stage_id, contact_id, owner_id, title, value, status)
  SELECT $1, pipe.id, stage.id, conv.contact_id,
         COALESCE(conv.assignee_id, contact_updated.owner_id),
         contact_updated.name, 0, stage.status
    FROM conv, contact_updated, pipe, stage
   WHERE NOT EXISTS (SELECT 1 FROM existing_opp)
  RETURNING id, owner_id, pipeline_id, stage_id
)
SELECT conv.conversation_id, conv.contact_id, conv.assignee_id, conv.area,
       contact_updated.owner_id AS contact_owner_id,
       COALESCE(updated_opp.id, inserted_opp.id) AS opportunity_id,
       COALESCE(updated_opp.owner_id, inserted_opp.owner_id) AS opportunity_owner_id,
       COALESCE(updated_opp.pipeline_id, inserted_opp.pipeline_id) AS pipeline_id,
       COALESCE(updated_opp.stage_id, inserted_opp.stage_id) AS stage_id,
       (inserted_opp.id IS NOT NULL) AS opportunity_created
  FROM conv
  JOIN contact_updated ON contact_updated.id = conv.contact_id
  LEFT JOIN updated_opp ON true
  LEFT JOIN inserted_opp ON true`;

export async function syncContactOpportunity(
  {companyId, conversationId}, queryFn) {
  if (!companyId || !conversationId) return null;
  try {
    const r = await queryFn(
      syncSql('COALESCE(v.assignment_area, v.attention_area)'),
      [companyId, conversationId]);
    return r.rows[0] || null;
  } catch (error) {
    if (error?.code !== '42703') throw error;
    // Area columns not applied yet: sync without the area label.
    const r = await queryFn(syncSql('NULL::text'), [companyId, conversationId]);
    return r.rows[0] || null;
  }
}

// Fire-and-forget wrapper for webhook/assignment paths: syncing the
// modules must never break message ingestion for any provider.
export function syncContactOpportunitySafe(args, queryFn) {
  return syncContactOpportunity(args, queryFn).catch(error => {
    console.warn('[contact-opportunity] sync skipped:',
      error?.code || error?.message);
    return null;
  });
}

// One-shot repair for chats that arrived before this sync existed: when
// Oportunidades is opened, contacts with a WhatsApp conversation but no
// open opportunity get one (latest 500 conversations, company-scoped).
// Throttled by the caller; idempotent because existing open deals win.
export async function backfillContactOpportunities(companyId, queryFn) {
  if (!companyId) return null;
  const r = await queryFn(`
WITH lock AS MATERIALIZED (
  SELECT pg_advisory_xact_lock(
    hashtextextended($1::text || ':contact-opportunity-backfill', 0)) AS locked
),
latest AS MATERIALIZED (
  SELECT DISTINCT ON (v.contact_id)
         v.id AS conversation_id, v.contact_id, v.assignee_id
    FROM conversations v CROSS JOIN lock
   WHERE v.company_id = $1 AND v.channel = 'whatsapp'
   ORDER BY v.contact_id, v.updated_at DESC
   LIMIT 500
),
contact_updated AS (
  UPDATE contacts c
     SET owner_id = COALESCE(latest.assignee_id, c.owner_id),
         source = COALESCE(NULLIF(c.source, ''), 'whatsapp'),
         updated_at = GREATEST(c.updated_at, now())
    FROM latest
   WHERE c.id = latest.contact_id AND c.company_id = $1
  RETURNING c.id, c.name, c.owner_id
),
existing_pipe AS (
  SELECT p.id FROM pipelines p
   WHERE p.company_id = $1 AND EXISTS (SELECT 1 FROM latest)
   ORDER BY p.created_at, p.id LIMIT 1
),
inserted_pipe AS (
  INSERT INTO pipelines(company_id, name)
  SELECT $1, 'Ventas'
   WHERE EXISTS (SELECT 1 FROM latest)
     AND NOT EXISTS (SELECT 1 FROM existing_pipe)
  RETURNING id
),
pipe AS (
  SELECT id FROM existing_pipe UNION ALL SELECT id FROM inserted_pipe LIMIT 1
),
existing_stage AS (
  SELECT s.id, s.status, s.position FROM stages s JOIN pipe ON pipe.id = s.pipeline_id
   WHERE s.status = 'open' ORDER BY s.position, s.id LIMIT 1
),
inserted_stages AS (
  INSERT INTO stages(pipeline_id, name, position, status)
  SELECT pipe.id, d.name,
         COALESCE((SELECT MAX(s2.position) FROM stages s2
                    WHERE s2.pipeline_id = pipe.id), -1)
           + row_number() OVER (ORDER BY d.ord),
         d.status
    FROM pipe
    CROSS JOIN (VALUES ('Novo Lead',0,'open'),('Qualificação',1,'open'),
      ('Proposta',2,'open'),('Vendido',3,'won'),('Perdido',4,'lost'))
      AS d(name, ord, status)
   WHERE NOT EXISTS (SELECT 1 FROM existing_stage)
     AND NOT EXISTS (SELECT 1 FROM stages s3
                      WHERE s3.pipeline_id = pipe.id
                        AND lower(s3.name) = lower(d.name))
  RETURNING id, status, position
),
stage AS (
  SELECT id, status, position FROM existing_stage
  UNION ALL
  SELECT id, status, position FROM inserted_stages WHERE status = 'open'
  ORDER BY position
  LIMIT 1
),
inserted_opp AS (
  INSERT INTO opportunities(
    company_id, pipeline_id, stage_id, contact_id, owner_id, title, value, status)
  SELECT $1, pipe.id, stage.id, latest.contact_id,
         COALESCE(latest.assignee_id, contact_updated.owner_id),
         contact_updated.name, 0, stage.status
    FROM latest
    JOIN contact_updated ON contact_updated.id = latest.contact_id
    CROSS JOIN pipe CROSS JOIN stage
   WHERE NOT EXISTS (
     SELECT 1 FROM opportunities o
      WHERE o.company_id = $1 AND o.contact_id = latest.contact_id
        AND o.status = 'open' AND o.deleted_at IS NULL)
  RETURNING id
)
SELECT count(*)::int AS created FROM inserted_opp`, [companyId]);
  return r.rows[0] || null;
}

export function backfillContactOpportunitiesSafe(companyId, queryFn) {
  return backfillContactOpportunities(companyId, queryFn).catch(error => {
    console.warn('[contact-opportunity] backfill skipped:',
      error?.code || error?.message);
    return null;
  });
}
