import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  normalizeDashboard, normalizeAnalytics, normalizeCommercialAudit,
  normalizeWhatsappActivity, sectionInitial, sectionReduce
} from '../src/dashboard-state.js';
import {createConcurrencyLimiter} from '../server/concurrency.js';
import {resolvePermissions, permissionAllows} from '../server/user-permissions.js';

const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');

test('root cause: openConversationId state is declared before use in App', () => {
  // Regression: the assignment modal (#188) used openConversationId /
  // setOpenConversationId in App without declaring the state, so the
  // first render after login threw ReferenceError and, with no error
  // boundary, the whole CRM disappeared.
  assert.match(main, /const\[openConversationId,setOpenConversationId\]=useState\(null\)/);
  assert.doesNotMatch(main, /useState\(openConversationId\|\|null\)/);
});

test('error boundary keeps shell/sections on screen with retry', () => {
  assert.match(main, /class ErrorBoundary extends React\.Component/);
  assert.match(main, /getDerivedStateFromError/);
  // Global modal, module content and dashboard sections are wrapped.
  assert.match(main, /<ErrorBoundary resetKey=\{user\?\.id\}><IncomingWhatsappNotifications/);
  assert.match(main, /<ErrorBoundary resetKey=\{page\+tick\}><Content/);
  assert.match(main, /<ErrorBoundary resetKey="commercial-audit">/);
  assert.match(main, /<ErrorBoundary resetKey="whatsapp-activity">/);
});

test('partial failure keeps last good data and surfaces retry, never blanks', () => {
  let state = sectionReduce(sectionInitial, {type: 'start'});
  assert.equal(state.loading, true);
  state = sectionReduce(state, {type: 'success', data: normalizeDashboard({leads: 7})});
  assert.equal(state.data.leads, 7);
  state = sectionReduce(state, {type: 'start'});
  assert.equal(state.data.leads, 7, 'reload keeps previous data visible');
  state = sectionReduce(state, {type: 'failure', error: 'timeout'});
  assert.equal(state.data.leads, 7, 'failure does not clear the screen');
  assert.equal(state.error, 'timeout');
  assert.equal(state.loading, false);
  state = sectionReduce(state, {type: 'success', data: normalizeDashboard({leads: 8})});
  assert.equal(state.error, '');
  assert.equal(state.data.leads, 8);
});

test('partial/odd payloads normalize to safe shapes for every section', () => {
  assert.deepEqual(normalizeDashboard(null),
    {leads: 0, deals: {n: 0, amount: 0}, won: 0, conversations: 0, pendingTasks: 0});
  assert.deepEqual(normalizeDashboard({leads: '3', deals: null, won: 'x'}).deals,
    {n: 0, amount: 0});
  const analytics = normalizeAnalytics({conversionPct: '12.5', topOpportunityTopics: 'nope'});
  assert.equal(analytics.conversionPct, 12.5);
  assert.deepEqual(analytics.topOpportunityTopics, []);
  assert.equal(normalizeAnalytics({}).firstResponseMinutes, null);
  const audit = normalizeCommercialAudit({campaigns: undefined, contacts: [null, {name: 'Ana'}]});
  assert.deepEqual(audit.campaigns, []);
  assert.equal(audit.contacts.length, 1);
  assert.equal(audit.funnel.open, 0);
  const activity = normalizeWhatsappActivity({items: 'x', counts: null});
  assert.deepEqual(activity.items, []);
  assert.equal(activity.counts.inbound, 0);
  // Full payloads pass through with values intact.
  const full = normalizeCommercialAudit({
    funnel: {open: 2, won: 1, won_value: 500, total: 3},
    campaigns: [{id: 'c1', name: 'Promo', sent: 10, wins: 2,
      conversion_pct: 20, attributed_value: 500, estimated_roi_pct: null}],
    contacts: [], totals: {attributed_wins: 2, attributed_value: 500}
  });
  assert.equal(full.campaigns[0].wins, 2);
  assert.equal(full.totals.attributed_value, 500);
});

test('dashboard sections load independently with visible error + retry', () => {
  for (const path of ["'/dashboard'", "'/dashboard/business-analytics'",
    "'/dashboard/commercial-audit?contact_search='",
    "'/dashboard/whatsapp-activity'"]) {
    assert.ok(main.includes('useDataState(' + path), path);
  }
  assert.match(main, /<SectionError error=\{dashSection\.error\} retry=\{dashSection\.retry\}/);
  assert.match(main, /<SectionError error=\{analyticsSection\.error\}/);
  assert.match(main, /data\.campaigns\?\.\length/);
});

test('agent role can view dashboard by default in any company', () => {
  // Barão/Zarko agents created after the backfill have no permission rows;
  // role defaults must still allow dashboard view (no blank/403 screen).
  const {permissions} = resolvePermissions('agent', []);
  assert.equal(permissionAllows(permissions, 'dashboard', 'view'), true);
  const manager = resolvePermissions('manager', []).permissions;
  assert.equal(permissionAllows(manager, 'dashboard', 'view'), true);
});

test('tenant query concurrency is capped below pool size', async () => {
  const limiter = createConcurrencyLimiter(6);
  let active = 0, peak = 0;
  const job = () => limiter.run(async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 5));
    active--;
  });
  await Promise.all(Array.from({length: 15}, job)); // dashboard fan-out
  assert.equal(peak, 6);
  const db = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
  assert.match(db, /createConcurrencyLimiter/);
  assert.match(db, /pipeline:true/);
});
