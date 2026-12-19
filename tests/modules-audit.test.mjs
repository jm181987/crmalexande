import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PERMISSION_MODULES, defaultPermissionsForRole, resolvePermissions,
  permissionAllows, moduleKeyForPath, actionForRequest
} from '../server/user-permissions.js';

const src = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

// Every visible module route maps to its permission module, for the
// actions the UI actually performs.
const ROUTES = [
  ['GET', '/api/dashboard', 'dashboard', 'view'],
  ['GET', '/api/dashboard/whatsapp-incoming', 'conversations', 'view'],
  ['GET', '/api/conversations', 'conversations', 'view'],
  ['POST', '/api/conversations', 'conversations', 'create'],
  ['POST', '/api/conversations/x/read', 'conversations', 'edit'],
  ['POST', '/api/conversations/x/messages', 'conversations', 'edit'],
  ['POST', '/api/conversations/x/knjpro-send', 'conversations', 'edit'],
  ['POST', '/api/conversations/x/builderbot-send', 'conversations', 'edit'],
  ['POST', '/api/conversations/x/evolution-send', 'conversations', 'edit'],
  ['POST', '/api/conversations/x/inventory-send', 'conversations', 'edit'],
  ['PUT', '/api/conversations/x/knjpro-ai', 'conversations', 'edit'],
  ['PUT', '/api/conversations/x/builderbot-ai', 'conversations', 'edit'],
  ['GET', '/api/agent-areas', 'conversations', 'view'],
  ['GET', '/api/contacts', 'contacts', 'view'],
  ['POST', '/api/contacts', 'contacts', 'create'],
  ['PATCH', '/api/contacts/x', 'contacts', 'edit'],
  ['DELETE', '/api/contacts/x', 'contacts', 'delete'],
  ['POST', '/api/smart-lists', 'contacts', 'create'],
  ['GET', '/api/opportunities', 'opportunities', 'view'],
  ['POST', '/api/opportunities', 'opportunities', 'create'],
  ['PATCH', '/api/opportunities/x/stage', 'opportunities', 'edit'],
  ['DELETE', '/api/opportunities/x', 'opportunities', 'delete'],
  ['GET', '/api/pipelines', 'opportunities', 'view'],
  ['GET', '/api/inventory', 'inventory', 'view'],
  ['POST', '/api/inventory', 'inventory', 'create'],
  ['PUT', '/api/inventory/x', 'inventory', 'edit'],
  ['DELETE', '/api/inventory/x', 'inventory', 'delete'],
  ['GET', '/api/appointments', 'calendar', 'view'],
  ['POST', '/api/appointments', 'calendar', 'create'],
  ['PUT', '/api/appointments/x', 'calendar', 'edit'],
  ['DELETE', '/api/appointments/x', 'calendar', 'delete'],
  ['GET', '/api/tasks', 'tasks', 'view'],
  ['POST', '/api/tasks', 'tasks', 'create'],
  ['PATCH', '/api/tasks/x', 'tasks', 'edit'],
  ['DELETE', '/api/tasks/x', 'tasks', 'delete'],
  ['GET', '/api/campaigns', 'campaigns', 'view'],
  ['POST', '/api/campaigns', 'campaigns', 'create'],
  ['POST', '/api/campaigns/x/pause', 'campaigns', 'edit'],
  ['GET', '/api/automation-rules', 'automation', 'view'],
  ['POST', '/api/automation-rules', 'automation', 'create'],
  ['GET', '/api/reports', 'reports', 'view'],
  ['GET', '/api/reviews', 'reviews', 'view'],
  ['POST', '/api/reviews', 'reviews', 'create'],
  ['PUT', '/api/campaign-consents/x', 'contacts', 'edit'],
  ['GET', '/api/dashboard/whatsapp-incoming', 'conversations', 'view'],
  ['GET', '/api/ai-settings', 'ai', 'view'],
  ['PUT', '/api/ai-settings', 'ai', 'edit'],
  ['POST', '/api/ai/draft', 'ai', 'edit'],
  ['GET', '/api/knowledge', 'ai', 'view'],
  ['GET', '/api/integrations', 'settings', 'view'],
  ['PATCH', '/api/company', 'settings', 'edit']
];

test('route -> module/action mapping covers every CRM module', () => {
  for (const [method, path, moduleKey, action] of ROUTES) {
    assert.equal(moduleKeyForPath(path, method), moduleKey,
      method + ' ' + path + ' module');
    assert.equal(actionForRequest(method, path), action,
      method + ' ' + path + ' action');
  }
  // Shell reads for every member; own guards decide the rest.
  assert.equal(moduleKeyForPath('/api/company/tools', 'GET'), null);
  assert.equal(moduleKeyForPath('/api/company', 'GET'), null);
  assert.equal(moduleKeyForPath('/api/users', 'GET'), null);
  assert.equal(moduleKeyForPath('/api/me/permissions', 'GET'), null);
});

test('agent defaults work every day-to-day module, no admin modules', () => {
  const {permissions} = resolvePermissions('agent', []);
  for (const [method, path, moduleKey, action] of ROUTES) {
    const allowed = permissionAllows(permissions, moduleKey, action);
    const adminOnly = ['campaigns', 'automation', 'settings'].includes(moduleKey);
    if (adminOnly || action === 'delete') {
      assert.equal(allowed, false, 'agent must not ' + method + ' ' + path);
    } else {
      assert.equal(allowed, true, 'agent must ' + method + ' ' + path);
    }
  }
});

test('manager defaults work every module except settings delete', () => {
  const permissions = defaultPermissionsForRole('manager');
  for (const key of PERMISSION_MODULES) {
    assert.equal(permissionAllows(permissions, key, 'view'), true, key);
    assert.equal(permissionAllows(permissions, key, 'create'), true, key);
    assert.equal(permissionAllows(permissions, key, 'edit'), true, key);
    assert.equal(permissionAllows(permissions, key, 'delete'),
      key !== 'settings', key + ' delete');
  }
});

test('owner defaults are full; configured restriction still wins', () => {
  const owner = defaultPermissionsForRole('owner');
  for (const key of PERMISSION_MODULES) {
    assert.equal(permissionAllows(owner, key, 'delete'), true, key);
  }
  const rows = PERMISSION_MODULES.map(module_key => ({
    module_key, can_view: module_key !== 'contacts',
    can_create: false, can_edit: false, can_delete: false}));
  const {permissions} = resolvePermissions('agent', rows);
  assert.equal(permissionAllows(permissions, 'contacts', 'view'), false);
  assert.equal(permissionAllows(permissions, 'opportunities', 'view'), true);
});

// Regression: creating an agent from Settings crashed with ReferenceError
// (agent_area used but never destructured) and platform creation ignored
// the area and never seeded permissions.
test('user creation destructures area and seeds permissions both paths', () => {
  const index = src('server/index.js');
  assert.match(index,
    /app\.post\('\/api\/users'[\s\S]{0,200}agent_area,agent_secondary_areas\}=req\.body/);
  assert.match(index,
    /app\.post\('\/api\/platform\/companies\/:id\/users'[\s\S]{0,3000}seedDefaultPermissions\(query,req\.params\.id/);
  assert.match(index, /cleanAreaName\(agent_area\)/);
});

// Regression: permissions editor showed an empty matrix for unconfigured
// users; saving it would lock them out of everything.
test('permissions editor returns role defaults when unconfigured', () => {
  const index = src('server/index.js');
  assert.match(index,
    /users\/:id\/permissions'[\s\S]{0,900}loadUserPermissions\(query,\{id:req\.params\.id,company_id:req\.user\.company_id,role:u\.rows\[0\]\.role\}\)/);
});

// Regression: company stock was invisible/unusable for manager/agent when
// the owner created it; agent edits only his own, manager edits any.
test('inventory is company stock, not creator stock', () => {
  const inventory = src('server/inventory.js');
  assert.doesNotMatch(inventory, /created_by=\$3|created_by=\$6|created_by=\$14/);
  assert.match(inventory, /editScope/);
  assert.match(inventory, /r\.delete\('\/inventory\/:id',editor/);
  assert.doesNotMatch(inventory, /owner_user_id=\$3/);
});

// Regression: agent assigned by area could not reply via Evolution or
// BuilderBot, nor pause the BuilderBot AI, on his own chat.
test('assigned agent replies and pauses AI on every provider', () => {
  const evolution = src('server/evolution-instances.js');
  assert.doesNotMatch(evolution,
    /conversations\/:id\/evolution-(send|media)'[\s\S]{0,1200}owner_user_id/);
  const builderbot = src('server/builderbot.js');
  assert.match(builderbot,
    /app\.post\('\/api\/conversations\/:id\/builderbot-send',auth,wrap/);
  assert.match(builderbot,
    /app\.put\('\/api\/conversations\/:id\/builderbot-ai',auth,wrap/);
  // Assignee scoping stays for agents in both handlers.
  assert.match(builderbot, /c\.assignee_id=\$3/);
});

// Regression: contact owned by someone else vanished for the responsible
// agent in Contactos/Tareas/Calendario/Oportunidades.
test('agent contact scope includes assigned-chat contacts', () => {
  const index = src('server/index.js');
  assert.match(index, /const contactScope=/);
  assert.ok((index.match(/contactScope\(/g) || []).length >= 8);
  assert.match(index, /cv\.assignee_id=\$/);
});

// Cross-company: no hardcoded Telegram destination for other companies.
test('telegram has no hardcoded cross-company chat', () => {
  assert.doesNotMatch(src('server/telegram-settings.js'), /-5468425894/);
});

// Optional tables must not 500 whole modules.
test('optional reminder/provider tables degrade, not 500', () => {
  const index = src('server/index.js');
  assert.match(index, /crm_appointment_reminders[\s\S]{0,400}42P01/);
  const builderbot = src('server/builderbot.js');
  assert.match(builderbot, /crm_builderbot_settings[\s\S]{0,200}42P01/);
});

test('frontend audit: permission editor covers all 13 modules, ai/reviews reachable, delete UIs exist', () => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const modules = readFileSync(new URL('../src/modules.jsx', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../server/modules.js', import.meta.url), 'utf8');
  for (const key of ['ai', 'reviews']) {
    assert.match(main, new RegExp("permissionModuleKeys=\\[[^\\]]*'" + key + "'"));
    assert.match(main, new RegExp("\\['" + key + "',"));
  }
  assert.doesNotMatch(main, /defaults=Object\.fromEntries\(permissionModuleKeys\.map\(k=>\[k,\{view:true/);
  for (const route of ["/automation-rules/:id", "/campaigns/:id", "/reviews/:id"]) {
    assert.ok(server.includes("r.delete('" + route + "'"), route);
  }
  assert.match(modules, /page==='reviews'/);
  assert.match(main, /canManagePipeline&&permissions\?\.create/);
});
