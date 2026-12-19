import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DEFAULT_STAGES, ensureDefaultPipeline}
  from '../server/pipeline-stages.js';

// In-memory DB honouring company scoping. ensureDefaultPipeline is one
// CTE in production; here its observable semantics are applied: create
// the default pipeline when missing, seed missing default stages into
// pipelines with <5 stages or no open stage (matched by name, never
// duplicated), and relocate orphan opportunities to the first open stage.
function fakeDb() {
  const state = {seq: 0, pipelines: [], stages: [], opportunities: []};
  const id = p => p + '-' + (++state.seq);
  const applyEnsure = companyId => {
    let pipes = state.pipelines.filter(p => p.company_id === companyId);
    if (!pipes.length) {
      const pipe = {id: id('pipe'), company_id: companyId, name: 'Ventas',
        created_at: new Date().toISOString()};
      state.pipelines.push(pipe);
      pipes = [pipe];
    }
    let stagesCreated = 0;
    for (const pipe of pipes) {
      const mine = state.stages.filter(s => s.pipeline_id === pipe.id);
      const open = mine.filter(s => s.status === 'open');
      if (mine.length >= DEFAULT_STAGES.length && open.length) continue;
      let position = mine.reduce((m, s) => Math.max(m, s.position), -1);
      for (const d of DEFAULT_STAGES) {
        if (mine.some(s => s.name.toLowerCase() === d.name.toLowerCase())) {
          continue;
        }
        state.stages.push({id: id('stage'), pipeline_id: pipe.id,
          name: d.name, position: ++position, status: d.status});
        stagesCreated++;
      }
    }
    const def = pipes.slice().sort((a, b) =>
      String(a.created_at).localeCompare(String(b.created_at)))[0];
    const firstOpen = state.stages
      .filter(s => s.pipeline_id === def.id && s.status === 'open')
      .sort((a, b) => a.position - b.position)[0];
    let repaired = 0;
    for (const opp of state.opportunities) {
      if (opp.company_id !== companyId || opp.deleted_at) continue;
      const valid = state.stages.some(s => s.id === opp.stage_id &&
        s.pipeline_id === opp.pipeline_id &&
        state.pipelines.some(p => p.id === s.pipeline_id &&
          p.company_id === companyId));
      if (!valid && firstOpen) {
        opp.pipeline_id = def.id;
        opp.stage_id = firstOpen.id;
        opp.status = 'open';
        repaired++;
      }
    }
    return {rowCount: 1, rows: [{pipeline_id: def.id,
      stages_created: stagesCreated, opportunities_repaired: repaired}]};
  };
  const queryFn = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes(':pipeline-stages')) return applyEnsure(params[0]);
    throw new Error('unexpected SQL: ' + s.slice(0, 110));
  };
  const stagesOf = companyId => state.stages.filter(s =>
    state.pipelines.some(p => p.id === s.pipeline_id &&
      p.company_id === companyId))
    .sort((a, b) => a.position - b.position);
  return {state, queryFn, stagesOf, id};
}

test('default stages are the five kanban estados with won/lost semantics', () => {
  assert.deepEqual(DEFAULT_STAGES.map(s => s.name),
    ['Novo Lead', 'Qualificação', 'Proposta', 'Vendido', 'Perdido']);
  assert.deepEqual(DEFAULT_STAGES.map(s => s.status),
    ['open', 'open', 'open', 'won', 'lost']);
});

test('company without pipeline/stages gets the full kanban, idempotently', async () => {
  const {state, queryFn, stagesOf} = fakeDb();
  const first = await ensureDefaultPipeline('co-barao', queryFn);
  assert.equal(first.stages_created, 5);
  assert.deepEqual(stagesOf('co-barao').map(s => s.name),
    DEFAULT_STAGES.map(s => s.name));
  assert.deepEqual(stagesOf('co-barao').map(s => s.position), [0, 1, 2, 3, 4]);
  // Re-opening Oportunidades never duplicates estados.
  const again = await ensureDefaultPipeline('co-barao', queryFn);
  assert.equal(again.stages_created, 0);
  assert.equal(state.pipelines.length, 1);
  assert.equal(state.stages.length, 5);
});

test('chat pipeline with only Novo Lead is completed; chat opportunity visible and movable', async () => {
  const {state, queryFn, stagesOf, id} = fakeDb();
  // What the chat sync used to leave behind in Barão.
  const pipe = {id: id('pipe'), company_id: 'co-barao', name: 'Ventas',
    created_at: new Date().toISOString()};
  const lead = {id: id('stage'), pipeline_id: pipe.id, name: 'Novo Lead',
    position: 0, status: 'open'};
  state.pipelines.push(pipe);
  state.stages.push(lead);
  const opp = {id: id('opp'), company_id: 'co-barao', pipeline_id: pipe.id,
    stage_id: lead.id, contact_id: 'contact-1', owner_id: 'agent-barao',
    title: 'Cliente chat', status: 'open', deleted_at: null};
  state.opportunities.push(opp);

  await ensureDefaultPipeline('co-barao', queryFn);
  const stages = stagesOf('co-barao');
  assert.equal(stages.length, 5);
  // Opportunity sits in a visible kanban column with its responsible.
  assert.ok(stages.some(s => s.id === opp.stage_id));
  assert.equal(opp.owner_id, 'agent-barao');
  // Moving between estados persists (PATCH /opportunities/:id/stage
  // semantics: stage + status from the target stage).
  const proposta = stages.find(s => s.name === 'Proposta');
  opp.stage_id = proposta.id;
  opp.status = proposta.status;
  await ensureDefaultPipeline('co-barao', queryFn);
  assert.equal(state.opportunities[0].stage_id, proposta.id);
  assert.equal(state.stages.length, 5);
});

test('orphan opportunity is relocated to the first open stage, not lost', async () => {
  const {state, queryFn, stagesOf, id} = fakeDb();
  const orphan = {id: id('opp'), company_id: 'co-barao',
    pipeline_id: 'pipe-borrado', stage_id: 'stage-borrado',
    contact_id: 'contact-1', owner_id: 'agent-barao', title: 'Huérfana',
    status: 'open', deleted_at: null};
  state.opportunities.push(orphan);
  const r = await ensureDefaultPipeline('co-barao', queryFn);
  assert.equal(r.opportunities_repaired, 1);
  const stages = stagesOf('co-barao');
  assert.equal(orphan.stage_id, stages[0].id);
  assert.equal(orphan.pipeline_id, stages[0].pipeline_id);
  assert.equal(orphan.status, 'open');
});

test('companies never mix estados or opportunities', async () => {
  const {state, queryFn, stagesOf} = fakeDb();
  await ensureDefaultPipeline('co-barao', queryFn);
  await ensureDefaultPipeline('co-zarko', queryFn);
  assert.equal(stagesOf('co-barao').length, 5);
  assert.equal(stagesOf('co-zarko').length, 5);
  assert.notEqual(stagesOf('co-barao')[0].pipeline_id,
    stagesOf('co-zarko')[0].pipeline_id);
  assert.equal(state.pipelines.length, 2);
});

test('APIs ensure estados on open and chat sync seeds the defaults', () => {
  const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const sync = readFileSync(
    new URL('../server/contact-opportunity-sync.js', import.meta.url), 'utf8');
  const stages = readFileSync(
    new URL('../server/pipeline-stages.js', import.meta.url), 'utf8');
  // Opening the kanban repairs/creates estados before listing them.
  assert.match(index, /app\.get\('\/api\/pipelines'[\s\S]{0,300}ensureDefaultPipelineSafe\(req\.user\.company_id,query\)/);
  assert.match(index, /ensureDefaultPipelineSafe\(backfillKey,query\)/);
  // Owner/manager keep stage management; agents move deals in the kanban.
  assert.match(index, /app\.post\('\/api\/pipelines\/:pipelineId\/stages',auth,manager/);
  assert.match(index, /app\.patch\('\/api\/opportunities\/:id\/stage',auth/);
  // Chat-created funnel carries all five estados, opp in the first open one.
  for (const name of DEFAULT_STAGES.map(s => s.name)) {
    assert.ok(sync.includes(`'${name}'`), name);
    assert.ok(stages.includes(`'${name}'`), name);
  }
  assert.match(stages, /company_id = \$1/);
});
