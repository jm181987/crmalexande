import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canSeeLostAlerts, shapeLostAlert, recordLostOpportunity, fetchLostAlerts,
} from '../server/lost-opportunity-alerts.js';

const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');

test('only owner/manager of the company see lost alerts', async () => {
  assert.equal(canSeeLostAlerts({ role: 'owner' }), true);
  assert.equal(canSeeLostAlerts({ role: 'manager' }), true);
  assert.equal(canSeeLostAlerts({ role: 'agent' }), false);
  let queried = false;
  const rows = await fetchLostAlerts(async () => { queried = true; return { rows: [] }; },
    { role: 'agent', company_id: 'c1' }, '2026-12-22T00:00:00Z');
  assert.deepEqual(rows, []);
  assert.equal(queried, false);
});

test('recording a lost opportunity stores opportunity, client, seller and reason', async () => {
  const calls = [];
  await recordLostOpportunity(async (sql, args) => { calls.push([sql, args]); return { rows: [] }; }, {
    companyId: 'company-1',
    actor: { id: 'seller-1', name: 'Vendedor Uno' },
    opportunity: { id: 'opp-1', title: 'Heladera', owner_name: 'Vendedor Uno' },
    contactName: 'Cliente Uno',
    lostReason: '  Precio alto  ',
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /INSERT INTO public\.audit_logs/);
  assert.match(calls[0][0], /opportunity_lost/);
  assert.equal(calls[0][1][0], 'company-1');
  assert.equal(calls[0][1][1], 'seller-1');
  assert.equal(calls[0][1][2], 'opp-1');
  assert.deepEqual(JSON.parse(calls[0][1][3]), {
    title: 'Heladera', contact_name: 'Cliente Uno',
    seller_name: 'Vendedor Uno', owner_name: 'Vendedor Uno',
    lost_reason: 'Precio alto',
  });
});

test('fetch is company-scoped and shaped for the manager notice', async () => {
  let seen;
  const rows = await fetchLostAlerts(async (sql, args) => {
    seen = [sql, args];
    return { rows: [{ id: 7, entity_id: 'opp-1', created_at: '2026-12-22T13:00:00Z',
      details: { title: 'Heladera', contact_name: 'Cliente Uno', seller_name: 'Vendedor Uno', lost_reason: 'Precio alto' } }] };
  }, { role: 'manager', company_id: 'company-1' }, '2026-12-22T00:00:00Z');
  assert.match(seen[0], /a\.company_id=\$1/);
  assert.match(seen[0], /opportunity_lost/);
  assert.deepEqual(seen[1], ['company-1', '2026-12-22T00:00:00Z']);
  assert.deepEqual(rows, [shapeLostAlert({ id: 7, entity_id: 'opp-1', created_at: '2026-12-22T13:00:00Z',
    details: { title: 'Heladera', contact_name: 'Cliente Uno', seller_name: 'Vendedor Uno', lost_reason: 'Precio alto' } })]);
  assert.equal(rows[0].lost_reason, 'Precio alto');
});

test('creating directly in Perdido requires reason and alerts; moving alerts only on transition', () => {
  const post = index.slice(index.indexOf("app.post('/api/opportunities'"), index.indexOf("app.patch('/api/opportunities/:id'"));
  assert.match(post, /lost_reason/);
  assert.match(post, /Loss reason required/);
  assert.match(post, /notifyLostOpportunity/);
  const patch = index.slice(index.indexOf("app.patch('/api/opportunities/:id/stage'"), index.indexOf("app.get('/api/conversations'"));
  assert.match(patch, /previous_status/);
  assert.match(patch, /status==='lost'&&previous_status!=='lost'/);
  assert.match(patch, /notifyLostOpportunity/);
});

test('alert rides the existing poll, no extra polling, notice shows reason', () => {
  assert.match(index, /lost_since/);
  assert.match(index, /lost_alerts/);
  assert.match(main, /lost_since=/);
  assert.match(main, /lost_notice/);
  assert.match(main, /lost_reason/);
});
