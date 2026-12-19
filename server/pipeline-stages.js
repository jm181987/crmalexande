// Default sales funnel stages (estados) for the Opportunities kanban.
//
// Cause of the live bug: GET /api/pipelines only returned whatever already
// existed. A company whose pipeline was created by the chat sync
// (contact-opportunity-sync) had a single stage ('Novo Lead'), and a
// company with no pipeline — or a legacy pipeline with no stages — got
// zero columns, so the kanban could not be used at all. Opportunities
// pointing at a deleted/foreign stage also disappeared from every column.
//
// ensureDefaultPipeline() repairs that idempotently, in one statement,
// scoped by company_id (Barão/Zarko never mix):
//   * creates the default pipeline ('Ventas') when the company has none;
//   * seeds the missing default stages into every company pipeline that
//     has fewer than the five defaults or no open stage — existing custom
//     stages are kept, defaults are matched by name so nothing duplicates
//     on re-open;
//   * relocates opportunities whose stage is missing or belongs to
//     another pipeline/company into the default pipeline's first open
//     stage instead of letting them vanish from the kanban.
// Owner/manager stage creation/rename stays in server/index.js; agents
// just use the kanban (move = PATCH /opportunities/:id/stage).

export const DEFAULT_STAGES = [
  {name: 'Novo Lead', status: 'open'},
  {name: 'Qualificação', status: 'open'},
  {name: 'Proposta', status: 'open'},
  {name: 'Vendido', status: 'won'},
  {name: 'Perdido', status: 'lost'}
];

const defaultsValues = DEFAULT_STAGES
  .map((s, i) => `('${s.name}', ${i}, '${s.status}')`).join(', ');

export async function ensureDefaultPipeline(companyId, queryFn) {
  if (!companyId) return null;
  const r = await queryFn(`
WITH lock AS MATERIALIZED (
  SELECT pg_advisory_xact_lock(
    hashtextextended($1::text || ':pipeline-stages', 0)) AS locked
),
existing_pipes AS MATERIALIZED (
  SELECT p.id, p.created_at FROM pipelines p CROSS JOIN lock
   WHERE p.company_id = $1
),
inserted_pipe AS (
  INSERT INTO pipelines(company_id, name)
  SELECT $1, 'Ventas'
   WHERE NOT EXISTS (SELECT 1 FROM existing_pipes)
  RETURNING id, created_at
),
pipes AS (
  SELECT id, created_at FROM existing_pipes
  UNION ALL SELECT id, created_at FROM inserted_pipe
),
default_pipe AS (
  SELECT id FROM pipes ORDER BY created_at, id LIMIT 1
),
defaults(name, ord, status) AS (VALUES ${defaultsValues}),
pipe_stats AS (
  SELECT p.id AS pipeline_id,
         count(s.id)::int AS stage_count,
         count(s.id) FILTER (WHERE s.status = 'open')::int AS open_count,
         COALESCE(max(s.position), -1) AS max_position
    FROM pipes p
    LEFT JOIN stages s ON s.pipeline_id = p.id
   GROUP BY p.id
),
missing AS (
  SELECT ps.pipeline_id, d.name, d.status, ps.max_position,
         row_number() OVER (PARTITION BY ps.pipeline_id ORDER BY d.ord) AS rn
    FROM pipe_stats ps
    CROSS JOIN defaults d
   WHERE (ps.stage_count < ${DEFAULT_STAGES.length} OR ps.open_count = 0)
     AND NOT EXISTS (
       SELECT 1 FROM stages s
        WHERE s.pipeline_id = ps.pipeline_id
          AND lower(s.name) = lower(d.name))
),
inserted_stages AS (
  INSERT INTO stages(pipeline_id, name, position, status)
  SELECT pipeline_id, name, max_position + rn, status FROM missing
  RETURNING id, pipeline_id, name, position, status
),
first_open AS (
  SELECT id, pipeline_id FROM (
    SELECT s.id, s.pipeline_id, s.position
      FROM stages s JOIN default_pipe dp ON dp.id = s.pipeline_id
     WHERE s.status = 'open'
    UNION ALL
    SELECT i.id, i.pipeline_id, i.position
      FROM inserted_stages i JOIN default_pipe dp ON dp.id = i.pipeline_id
     WHERE i.status = 'open'
  ) open_stages
  ORDER BY position, id
  LIMIT 1
),
repaired AS (
  UPDATE opportunities o
     SET pipeline_id = fo.pipeline_id,
         stage_id = fo.id,
         status = 'open',
         updated_at = now()
    FROM first_open fo
   WHERE o.company_id = $1 AND o.deleted_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM stages s
       JOIN pipelines p ON p.id = s.pipeline_id AND p.company_id = $1
        WHERE s.id = o.stage_id AND s.pipeline_id = o.pipeline_id)
  RETURNING o.id
)
SELECT (SELECT id FROM default_pipe) AS pipeline_id,
       (SELECT count(*)::int FROM inserted_stages) AS stages_created,
       (SELECT count(*)::int FROM repaired) AS opportunities_repaired`,
  [companyId]);
  return r.rows[0] || null;
}

// Opening Oportunidades must never fail because the repair could not run.
export function ensureDefaultPipelineSafe(companyId, queryFn) {
  return ensureDefaultPipeline(companyId, queryFn).catch(error => {
    console.warn('[pipeline-stages] ensure skipped:',
      error?.code || error?.message);
    return null;
  });
}
