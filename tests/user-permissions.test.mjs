import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERMISSION_MODULES, defaultPermissionsForRole, resolvePermissions,
  permissionAllows, seedDefaultPermissions
} from '../server/user-permissions.js';
import {registerAgentAreaRoutes} from '../server/agent-areas.js';
import {canSeeConversation} from '../server/conversation-queries.js';

// Barão bug: agent with area created, no permission rows -> was locked out.
test('agent without configured rows gets role defaults and can work chats', () => {
  const {permissions, configured} = resolvePermissions('agent', []);
  assert.equal(configured, false);
  assert.equal(permissionAllows(permissions, 'conversations', 'view'), true);
  assert.equal(permissionAllows(permissions, 'conversations', 'edit'), true);
  assert.equal(permissionAllows(permissions, 'dashboard', 'view'), true);
  assert.equal(permissionAllows(permissions, 'settings', 'view'), false);
  assert.equal(permissionAllows(permissions, 'campaigns', 'view'), false);
  assert.equal(permissionAllows(permissions, 'conversations', 'delete'), false);
});

test('agent without area also enters with defaults (queue rules unchanged)', () => {
  const {permissions} = resolvePermissions('agent', undefined);
  assert.equal(permissionAllows(permissions, 'conversations', 'view'), true);
});

test('configured rows win exactly: explicit restriction is never overridden', () => {
  const rows = PERMISSION_MODULES.map(module_key => ({
    module_key, can_view: module_key !== 'conversations',
    can_create: false, can_edit: false, can_delete: false}));
  const {permissions, configured} = resolvePermissions('agent', rows);
  assert.equal(configured, true);
  assert.equal(permissionAllows(permissions, 'conversations', 'view'), false);
});

test('manager and owner defaults', () => {
  assert.equal(permissionAllows(
    defaultPermissionsForRole('manager'), 'conversations', 'edit'), true);
  assert.equal(permissionAllows(
    defaultPermissionsForRole('owner'), 'settings', 'delete'), true);
  assert.equal(permissionAllows(
    defaultPermissionsForRole('unknown'), 'conversations', 'view'), false);
});

test('seedDefaultPermissions writes full matrix for agent, skips owner', async () => {
  const calls = [];
  const query = async (sql, params) => { calls.push(params); return {rowCount: 1}; };
  assert.equal(await seedDefaultPermissions(query, 'barao', 'a1', 'agent'), true);
  assert.equal(calls.length, PERMISSION_MODULES.length);
  const conv = calls.find(p => p[2] === 'conversations');
  assert.deepEqual(conv.slice(0, 2), ['barao', 'a1']);
  assert.deepEqual(conv.slice(3), [true, true, true, false]);
  calls.length = 0;
  assert.equal(await seedDefaultPermissions(query, 'barao', 'o1', 'owner'), false);
  assert.equal(calls.length, 0);
});

// Agent-areas read: agent sees own company areas + only himself; PUT stays
// owner/manager; another company never leaks.
function fakeApp() {
  const routes = {};
  const app = {
    get: (path, ...handlers) => { routes['get ' + path] = handlers; },
    put: (path, ...handlers) => { routes['put ' + path] = handlers; }
  };
  return {app, routes};
}
const passthrough = (req, res, next) => next();
const managerOnly = (req, res, next) =>
  ['owner', 'manager'].includes(req.user.role)
    ? next() : res.status(403).json({error: 'Forbidden'});

async function callRoute(handlers, user) {
  const req = {user, body: {}};
  const res = {statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }};
  let i = 0;
  const next = async () => { const h = handlers[i++]; if (h) await h(req, res, next); };
  await next();
  return res;
}

test('agent reads his Barão areas read-only, filtered to himself', async () => {
  const {app, routes} = fakeApp();
  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('crm_agent_area_settings')) {
      return {rowCount: 1, rows: [{enabled: true, min_confidence: 0.65}]};
    }
    if (s.includes('crm_agent_area_rules')) {
      const rules = params[0] === 'barao'
        ? [{area: 'Bazar', keywords: ['bazar'], enabled: true, priority: 1}]
        : [{area: 'Ventas', keywords: [], enabled: true, priority: 1}];
      return {rowCount: rules.length, rows: rules};
    }
    if (s.includes('FROM users')) {
      const users = [
        {id: 'a-barao', company_id: 'barao', name: 'Agente Barão',
         role: 'agent', agent_area: 'Bazar', agent_secondary_areas: []},
        {id: 'a-zarko', company_id: 'zarko', name: 'Agente Zarko',
         role: 'agent', agent_area: 'Ventas', agent_secondary_areas: []}
      ].filter(u => u.company_id === params[0]);
      return {rowCount: users.length, rows: users};
    }
    return {rowCount: 0, rows: []};
  };
  registerAgentAreaRoutes(app, {auth: passthrough, manager: managerOnly,
    query, asyncRoute: fn => fn});

  const agent = {id: 'a-barao', company_id: 'barao', role: 'agent'};
  const res = await callRoute(routes['get /api/agent-areas'], agent);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.read_only, true);
  assert.deepEqual(res.body.rules.map(r => r.area), ['Bazar']);
  assert.deepEqual(res.body.agents.map(a => a.id), ['a-barao']);
  assert.equal(res.body.agents[0].agent_area, 'Bazar');

  const put = await callRoute(routes['put /api/agent-areas'], agent);
  assert.equal(put.statusCode, 403);

  const owner = {id: 'o-barao', company_id: 'barao', role: 'owner'};
  const ownerRes = await callRoute(routes['get /api/agent-areas'], owner);
  assert.equal(ownerRes.statusCode, 200);
  assert.equal(ownerRes.body.read_only, false);
});

// Visibility: assigned agent sees his chat; other agent / other company no;
// owner and global admin in support (role owner on active company) see all.
test('conversation visibility by assignee and company', () => {
  const chat = {company_id: 'barao', assignee_id: 'a-barao'};
  assert.equal(canSeeConversation(
    {id: 'a-barao', company_id: 'barao', role: 'agent'}, chat), true);
  assert.equal(canSeeConversation(
    {id: 'a-otro', company_id: 'barao', role: 'agent'}, chat), false);
  assert.equal(canSeeConversation(
    {id: 'a-barao', company_id: 'zarko', role: 'agent'}, chat), false);
  assert.equal(canSeeConversation(
    {id: 'o-barao', company_id: 'barao', role: 'owner'}, chat), true);
  assert.equal(canSeeConversation(
    {id: 'admin', company_id: 'barao', role: 'owner', support_mode: true},
    chat), true);
});

// --- Granular action permissions -------------------------------------------
import {
  ACTION_PERMISSIONS, defaultActionPermissions, resolveActionPermissions,
  actionPermissionForRequest, validateActionPermissions, loadUserPermissions
} from '../server/user-permissions.js';
import fs from 'node:fs';

test('action defaults preserve historical role behavior', () => {
  const agent = defaultActionPermissions('agent');
  assert.equal(agent['conversations.reply'], true);
  assert.equal(agent['conversations.ai_control'], true);
  assert.equal(agent['conversations.assign'], false);
  assert.equal(agent['conversations.delete'], false);
  assert.equal(agent['contacts.delete'], false);
  assert.equal(agent['opportunities.move_stage'], true);
  assert.equal(agent['campaigns.send'], false);
  assert.equal(agent['settings.users'], false);
  const manager = defaultActionPermissions('manager');
  assert.equal(manager['conversations.assign'], true);
  assert.equal(manager['opportunities.pipelines_manage'], true);
  assert.equal(manager['ai.configure'], true);
  assert.equal(manager['conversations.delete'], false);
  assert.equal(manager['settings.users'], false);
  assert.equal(manager['settings.credentials'], false);
  const owner = defaultActionPermissions('owner');
  assert.ok(ACTION_PERMISSIONS.every(k => owner[k] === true));
});

test('explicit action restriction wins; partial rows keep other defaults', () => {
  const modules = defaultPermissionsForRole('agent');
  const {actions, configured} = resolveActionPermissions('agent', modules, [
    {permission_key: 'conversations.reply', allowed: false},
    {permission_key: 'conversations.assign', allowed: true}
  ]);
  assert.equal(configured, true);
  assert.equal(actions['conversations.reply'], false);
  assert.equal(actions['conversations.assign'], true);
  assert.equal(actions['conversations.ai_control'], true);
});

test('action grant never opens a module the user cannot view', () => {
  const modules = defaultPermissionsForRole('agent');
  modules.settings = {view: false, create: false, edit: false, delete: false};
  const {actions} = resolveActionPermissions('agent', modules, [
    {permission_key: 'settings.users', allowed: true},
    {permission_key: 'settings.permissions', allowed: true}
  ]);
  assert.equal(actions['settings.users'], false);
  assert.equal(actions['settings.permissions'], false);
});

test('request mapping covers sensitive actions, not plain reads', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000';
  assert.equal(actionPermissionForRequest(
    'POST', `/api/conversations/${id}/knjpro-send`), 'conversations.reply');
  assert.equal(actionPermissionForRequest(
    'POST', `/api/conversations/${id}/takeover`),
    'conversations.ai_control');
  assert.equal(actionPermissionForRequest(
    'PATCH', `/api/conversations/${id}/assign`), 'conversations.assign');
  assert.equal(actionPermissionForRequest(
    'DELETE', `/api/conversations/${id}`), 'conversations.delete');
  assert.equal(actionPermissionForRequest(
    'DELETE', `/api/contacts/${id}`), 'contacts.delete');
  assert.equal(actionPermissionForRequest(
    'PATCH', `/api/opportunities/${id}/stage`),
    'opportunities.move_stage');
  assert.equal(actionPermissionForRequest(
    'GET', '/api/dashboard/export.pdf'), 'reports.export');
  assert.equal(actionPermissionForRequest(
    'PUT', `/api/users/${id}/permissions`), 'settings.permissions');
  assert.equal(actionPermissionForRequest(
    'POST', '/api/appointments',
    {whatsapp_reminders: false, internal_reminders: false}), null);
  assert.equal(actionPermissionForRequest(
    'POST', '/api/appointments', {whatsapp_reminders: true}),
    'calendar.reminders_manage');
  assert.equal(actionPermissionForRequest('GET', '/api/contacts'), null);
});

test('validateActionPermissions rejects incomplete and locked grants', () => {
  const modules = defaultPermissionsForRole('manager');
  const actions = defaultActionPermissions('manager');
  assert.equal(validateActionPermissions(actions, modules), null);
  assert.match(validateActionPermissions({}, modules), /incompleta/);
  assert.match(validateActionPermissions(
    {...actions, 'settings.permissions': true}, modules), /owner/);
  assert.match(validateActionPermissions(
    {...actions, 'settings.branding': true}, modules), /identidad global/);
  const noSettings = {...modules,
    settings: {view: false, create: false, edit: false, delete: false}};
  assert.match(validateActionPermissions(
    {...actions, 'settings.users': true}, noSettings), /requiere ver/);
});

test('loadUserPermissions is company-scoped and degrades without tables', async () => {
  const seen = [];
  const missing = async (sql, params) => {
    seen.push(params);
    const e = new Error('missing'); e.code = '42P01'; throw e;
  };
  const loaded = await loadUserPermissions(missing,
    {id: 'a1', company_id: 'barao', role: 'agent'});
  assert.equal(loaded.actions['conversations.reply'], true);
  assert.ok(seen.every(p => p[0] === 'barao' && p[1] === 'a1'));

  const rows = async sql => String(sql).includes('action_permissions')
    ? {rows: [{permission_key: 'conversations.reply', allowed: false}]}
    : {rows: []};
  const restricted = await loadUserPermissions(rows,
    {id: 'a1', company_id: 'barao', role: 'agent'});
  assert.equal(restricted.actions['conversations.reply'], false);
});

test('API wiring: 403 granular, owner cannot be restricted, audit written', () => {
  const src = fs.readFileSync(
    new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(src, /USER_ACTION_PERMISSION_DENIED/);
  assert.match(src, /Los permisos de Owner no se pueden restringir/);
  assert.match(src, /user_permissions_updated/);
  assert.match(src, /Solo un owner puede crear o modificar owners/);
  assert.match(src, /authReadCache\.clear\(\)/);
  const sql = fs.readFileSync(
    new URL('../scripts/user-action-permissions.sql', import.meta.url), 'utf8');
  assert.match(sql, /crm_user_action_permissions/);
  assert.match(sql, /El usuario no pertenece a la empresa/);
});
