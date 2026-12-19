// Per-user module permissions.
//
// Bug (Barão, 2026-12-19): agents created after the one-time backfill
// (sql/user-module-permissions-backfill.sql) had NO rows in
// crm_user_module_permissions, and the API treated "not configured" as
// "denied" — so an agent with an area loaded in his own company entered
// and got «Permisos no configurados / Sin acceso a este módulo» even for
// Conversaciones, where his assigned chats live. Creating a user never
// seeded permissions either.
//
// Rule now: a user who belongs to the company (auth already loaded him
// from that company) and has NO configured rows gets his role defaults.
// Explicitly configured rows always win exactly as saved (the editor
// saves the full matrix), so an owner restriction is never overridden.
// Cross-company access stays impossible: rows and defaults are only
// ever resolved for req.user.company_id, loaded from the database.

export const PERMISSION_MODULES = [
  'dashboard', 'inventory', 'conversations', 'opportunities', 'contacts',
  'calendar', 'tasks', 'ai', 'automation', 'campaigns', 'reviews',
  'reports', 'settings'
];

const none = () => ({view: false, create: false, edit: false, delete: false});
const use = () => ({view: true, create: true, edit: true, delete: false});
const viewOnly = () => ({view: true, create: false, edit: false, delete: false});
const full = () => ({view: true, create: true, edit: true, delete: true});

export function defaultPermissionsForRole(role) {
  const out = Object.fromEntries(PERMISSION_MODULES.map(k => [k, none()]));
  if (role === 'owner') {
    for (const k of PERMISSION_MODULES) out[k] = full();
    return out;
  }
  if (role === 'manager') {
    for (const k of PERMISSION_MODULES) out[k] = k === 'settings' ? use() : full();
    return out;
  }
  if (role === 'agent') {
    // An agent works his assigned chats and the day-to-day modules,
    // including asking his own contacts for a review (the reviews route
    // is agent-scoped by design). No settings/campaigns/automation
    // administration.
    for (const k of ['dashboard', 'conversations', 'contacts',
      'opportunities', 'calendar', 'tasks', 'inventory', 'reviews']) {
      out[k] = use();
    }
    out.ai = {view: true, create: false, edit: true, delete: false};
    out.reports = viewOnly();
    return out;
  }
  return out;
}

// rows: configured crm_user_module_permissions rows for THIS user in
// THIS company. Zero rows = never configured -> role defaults.
export function resolvePermissions(role, rows = []) {
  if (!rows || !rows.length) {
    return {permissions: defaultPermissionsForRole(role), configured: false};
  }
  const permissions = Object.fromEntries(
    PERMISSION_MODULES.map(k => [k, none()]));
  for (const row of rows) {
    if (!PERMISSION_MODULES.includes(row.module_key)) continue;
    permissions[row.module_key] = {
      view: row.can_view === true,
      create: row.can_create === true,
      edit: row.can_edit === true,
      delete: row.can_delete === true
    };
  }
  return {permissions, configured: true};
}

// Which permission module guards an API path. Null = no module check
// (the route's own guard decides: auth/me, users list for selectors,
// platform administration, KNJ config owner/global-admin guard, ...).
// Every visible CRM module must map here, or a configured restriction
// silently does nothing and an agent default silently blocks a module
// the menu shows.
export function moduleKeyForPath(path, method = 'GET') {
  const p = String(path || '');
  const read = method === 'GET' || method === 'HEAD';
  // Company identity/tools are read by the app shell for every member;
  // only changing them is settings.
  if (p === '/api/company/tools') return null;
  if (p === '/api/company') return read ? null : 'settings';
  if (p === '/api/dashboard/whatsapp-incoming') return 'conversations';
  if (p === '/api/dashboard' || p.startsWith('/api/dashboard/')) {
    return 'dashboard';
  }
  if (/^\/api\/(settings|integrations|knjpro)(?:\/|$)/.test(p)) {
    return 'settings';
  }
  if (/^\/api\/(ai-provider|ai-settings|knowledge)(?:\/|$)/.test(p)) {
    return 'ai';
  }
  if (/^\/api\/branding(?:\/|$)/.test(p)) return read ? null : 'settings';
  if (/^\/api\/pipelines(?:\/|$)/.test(p)) return 'opportunities';
  if (/^\/api\/(round-robin|agent-areas)(?:\/|$)/.test(p)) {
    return 'conversations';
  }
  if (/^\/api\/appointments(?:\/|$)/.test(p)) return 'calendar';
  if (/^\/api\/(automation-rules|followup)(?:\/|$)/.test(p)) {
    return 'automation';
  }
  if (/^\/api\/campaign-consents(?:\/|$)/.test(p)) return 'contacts';
  if (/^\/api\/(campaign|campaigns|email-campaign|email-images|quote-followups)(?:\/|$)/.test(p) ||
      p === '/api/sendgrid/config-check') {
    return 'campaigns';
  }
  if (/^\/api\/smart-lists(?:\/|$)/.test(p)) return 'contacts';
  if (/^\/api\/inventory(?:\/|$)|^\/api\/inventory-images\//.test(p) ||
      p === '/api/inventory-notifications') {
    return 'inventory';
  }
  if (/^\/api\/(evolution|chat-media|whatsapp)(?:\/|$)/.test(p)) {
    return 'conversations';
  }
  if (/^\/api\/builderbot(?:\/|$)/.test(p)) return 'ai';
  for (const key of ['conversations', 'opportunities', 'contacts',
    'calendar', 'tasks', 'ai', 'automation', 'campaigns', 'reviews',
    'reports']) {
    if (p === '/api/' + key || p.startsWith('/api/' + key + '/')) return key;
  }
  return null;
}

// Which permission action a request needs. POST is "create" by default,
// but action-style POSTs on an existing record (send a message, mark
// read, pause a campaign, ask the AI for a draft) are edits: an agent
// with edit-but-not-create must still work his chats.
export function actionForRequest(method, path) {
  const p = String(path || '');
  if (method === 'GET' || method === 'HEAD') return 'view';
  if (method === 'PATCH' || method === 'PUT') return 'edit';
  if (method === 'DELETE') return 'delete';
  if (method !== 'POST') return null;
  if (/^\/api\/conversations\/[^/]+\/(read|messages|knjpro-send|knjpro-action|knjpro-message-action|knjpro-sync|builderbot-send|evolution-send|evolution-media|whatsapp-send|inventory-send|media-start|takeover|release-ai)$/.test(p) ||
      /^\/api\/conversations\/[^/]+\/(knjpro-media-finish|media-chunk|media-finish)\//.test(p) ||
      p === '/api/ai/draft' ||
      /^\/api\/campaigns\/[^/]+\/(pause|prepare|prepare-email)$/.test(p) ||
      p === '/api/builderbot/templates/send') {
    return 'edit';
  }
  return 'create';
}

export function permissionAllows(permissions, moduleKey, action) {
  const row = permissions?.[moduleKey];
  if (!row || !row[action]) return false;
  if (action !== 'view' && !row.view) return false;
  return true;
}

// Seed role defaults when a non-owner user is created, so the matrix is
// explicit from day one. Best-effort: if the permissions table does not
// exist yet, role defaults still apply at request time.
export async function seedDefaultPermissions(query, companyId, userId, role) {
  if (role === 'owner') return false;
  const defaults = defaultPermissionsForRole(role);
  try {
    for (const key of PERMISSION_MODULES) {
      const v = defaults[key];
      await query(
        'INSERT INTO public.crm_user_module_permissions' +
        '(company_id,user_id,module_key,can_view,can_create,can_edit,can_delete) ' +
        'VALUES($1,$2,$3,$4,$5,$6,$7) ' +
        'ON CONFLICT(company_id,user_id,module_key) DO NOTHING',
        [companyId, userId, key, v.view, v.create, v.edit, v.delete]);
    }
    return true;
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return false;
    throw error;
  }
}

// Granular action permissions, layered over the module CRUD matrix.
// The module matrix still decides which sections a user can open; these
// keys distinguish sensitive actions inside a module (reply vs. assign
// vs. delete a chat, manage users vs. merely open Settings, ...).
// No configured action rows = defaults derived from the resolved module
// matrix plus the historical role guards, so existing users keep exactly
// the behavior they had. An explicit row always wins over the default,
// but an action can never grant access to a module the user cannot view.
export const ACTION_PERMISSION_GROUPS = [
  {key: 'conversations', permissions: [
    'conversations.reply', 'conversations.ai_control',
    'conversations.assign', 'conversations.delete']},
  {key: 'contacts', permissions: [
    'contacts.delete', 'contacts.lists_manage']},
  {key: 'opportunities', permissions: [
    'opportunities.move_stage', 'opportunities.bulk_create',
    'opportunities.pipelines_manage']},
  {key: 'automation', permissions: [
    'automation.manage', 'automation.followup_settings']},
  {key: 'campaigns', permissions: ['campaigns.send']},
  {key: 'ai', permissions: ['ai.configure', 'ai.knowledge_manage']},
  {key: 'calendar', permissions: ['calendar.reminders_manage']},
  {key: 'inventory', permissions: [
    'inventory.files_manage', 'inventory.waitlist_manage']},
  {key: 'reports', permissions: ['reports.export']},
  {key: 'settings', permissions: [
    'settings.company', 'settings.branding', 'settings.users',
    'settings.permissions', 'settings.areas', 'settings.bots',
    'settings.integrations', 'settings.credentials']}
];
export const ACTION_PERMISSIONS = ACTION_PERMISSION_GROUPS
  .flatMap(group => group.permissions);
export const ACTION_PERMISSION_MODULE = Object.fromEntries(
  ACTION_PERMISSION_GROUPS.flatMap(group =>
    group.permissions.map(key => [key, group.key])));

// Historical role guards that the CRUD matrix alone did not express:
// assignment, pipelines, smart lists, areas and follow-up settings were
// owner/manager; deleting chats/contacts and company/users/branding/
// bots were owner-only; AI settings and knowledge were owner/manager.
const MANAGER_OR_OWNER = new Set([
  'conversations.assign', 'contacts.lists_manage',
  'opportunities.pipelines_manage', 'automation.followup_settings',
  'ai.configure', 'ai.knowledge_manage', 'settings.areas',
  'settings.integrations', 'inventory.waitlist_manage']);
const OWNER_ONLY_DEFAULT = new Set([
  'conversations.delete', 'contacts.delete', 'settings.company',
  'settings.branding', 'settings.users', 'settings.permissions',
  'settings.bots', 'settings.credentials']);
const MODULE_ACTION_DEFAULT = {
  'conversations.reply': ['conversations', 'edit'],
  'conversations.ai_control': ['conversations', 'edit'],
  'opportunities.move_stage': ['opportunities', 'edit'],
  'opportunities.bulk_create': ['opportunities', 'create'],
  'automation.manage': ['automation', 'edit'],
  'campaigns.send': ['campaigns', 'edit'],
  'calendar.reminders_manage': ['calendar', 'edit'],
  'inventory.files_manage': ['inventory', 'edit'],
  'reports.export': ['reports', 'view']
};

export function defaultActionPermissions(role, modulePermissions) {
  const modules = modulePermissions || defaultPermissionsForRole(role);
  const out = {};
  for (const key of ACTION_PERMISSIONS) {
    if (role === 'owner') { out[key] = true; continue; }
    if (OWNER_ONLY_DEFAULT.has(key)) { out[key] = false; continue; }
    if (MANAGER_OR_OWNER.has(key)) {
      out[key] = role === 'manager' &&
        modules[ACTION_PERMISSION_MODULE[key]]?.view === true;
      continue;
    }
    const [moduleKey, action] = MODULE_ACTION_DEFAULT[key] || [];
    out[key] = permissionAllows(modules, moduleKey, action);
  }
  return out;
}

// rows: configured crm_user_action_permissions rows for THIS user in
// THIS company. A partial set is fine: configured keys win, the rest
// keep their derived default, so adding a new catalog key later never
// silently grants or revokes it for already-configured users.
export function resolveActionPermissions(role, modulePermissions, rows = []) {
  const defaults = defaultActionPermissions(role, modulePermissions);
  const configured = new Set();
  const actions = {...defaults};
  for (const row of rows || []) {
    if (!ACTION_PERMISSIONS.includes(row.permission_key)) continue;
    configured.add(row.permission_key);
    actions[row.permission_key] = row.allowed === true;
  }
  // An action never opens a module the user cannot view. Owner is
  // unrestricted by design and cannot be restricted (see PUT route).
  if (role !== 'owner') {
    for (const key of ACTION_PERMISSIONS) {
      if (modulePermissions?.[ACTION_PERMISSION_MODULE[key]]?.view !== true) {
        actions[key] = false;
      }
    }
    // Changing permissions stays owner/global-admin only, whatever a
    // stored row says; the catalog lists it so the owner sees it locked.
    actions['settings.permissions'] = false;
  }
  return {actions, configured: configured.size > 0,
    configuredKeys: [...configured]};
}

export function actionPermissionAllows(actions, key) {
  return actions?.[key] === true;
}

// Which granular permission a request needs, if any. Null = the module
// CRUD matrix (and the route's own guards) already decide.
export function actionPermissionForRequest(method, path, body = {}) {
  const p = String(path || '');
  const write = !['GET', 'HEAD'].includes(method);
  if (/^\/api\/conversations\/[^/]+\/(messages|knjpro-send|knjpro-action|knjpro-message-action|builderbot-send|evolution-send|evolution-media|whatsapp-send|inventory-send|media-start)$/.test(p) ||
      /^\/api\/conversations\/[^/]+\/(knjpro-media-finish|media-chunk|media-finish)\//.test(p) ||
      p === '/api/builderbot/messages' ||
      p === '/api/builderbot/templates/send') {
    return 'conversations.reply';
  }
  if (/^\/api\/conversations\/[^/]+\/(takeover|release-ai|builderbot-ai|knjpro-ai|knjpro-sync)$/.test(p)) {
    return 'conversations.ai_control';
  }
  if (method === 'PATCH' &&
      /^\/api\/conversations\/[^/]+\/assign$/.test(p)) {
    return 'conversations.assign';
  }
  if (method === 'DELETE' && /^\/api\/conversations\/[^/]+$/.test(p)) {
    return 'conversations.delete';
  }
  if (method === 'DELETE' && /^\/api\/contacts\/[^/]+$/.test(p)) {
    return 'contacts.delete';
  }
  if (write && /^\/api\/smart-lists(?:\/|$)/.test(p)) {
    return 'contacts.lists_manage';
  }
  if (method === 'PATCH' &&
      /^\/api\/opportunities\/[^/]+\/stage$/.test(p)) {
    return 'opportunities.move_stage';
  }
  if (p === '/api/opportunities/bulk-from-contacts') {
    return 'opportunities.bulk_create';
  }
  if (write && /^\/api\/pipelines(?:\/|$)/.test(p)) {
    return 'opportunities.pipelines_manage';
  }
  if (write && /^\/api\/automation-rules(?:\/|$)/.test(p)) {
    return 'automation.manage';
  }
  if (write && p === '/api/opportunities/followup-settings') {
    return 'automation.followup_settings';
  }
  if (/^\/api\/campaigns\/[^/]+\/(pause|prepare|prepare-email)$/.test(p) ||
      p === '/api/quote-followups/prepare') {
    return 'campaigns.send';
  }
  if (write && /^\/api\/(ai-settings|ai-provider)(?:\/|$)/.test(p)) {
    return 'ai.configure';
  }
  if (write && /^\/api\/knowledge(?:\/|$)/.test(p)) {
    return 'ai.knowledge_manage';
  }
  if (write && /^\/api\/appointments(?:\/[^/]+)?$/.test(p) &&
      (body?.whatsapp_reminders === true ||
       body?.internal_reminders !== false)) {
    return 'calendar.reminders_manage';
  }
  if (p === '/api/inventory-images/upload' ||
      (method === 'DELETE' && /^\/api\/chat-media\/[^/]+$/.test(p))) {
    return 'inventory.files_manage';
  }
  if (write && (/^\/api\/inventory\/(?:waitlist|contact-settings)(?:\/|$)/.test(p) ||
      /^\/api\/inventory\/[^/]+\/waitlist(?:\/|$)/.test(p))) {
    return 'inventory.waitlist_manage';
  }
  if (p === '/api/dashboard/export.pdf') return 'reports.export';
  if (write && p === '/api/company') return 'settings.company';
  if (/^\/api\/branding(?:\/|$)/.test(p)) {
    return 'settings.branding';
  }
  if (write && /^\/api\/users(?:\/[^/]+)?$/.test(p)) {
    return 'settings.users';
  }
  if (/^\/api\/users\/[^/]+\/permissions$/.test(p)) {
    return 'settings.permissions';
  }
  if (write && /^\/api\/(agent-areas|round-robin)(?:\/|$)/.test(p)) {
    return 'settings.areas';
  }
  // Choosing the WhatsApp provider and assigning an instance to a user.
  // Technical bot credentials (KNJ/BuilderBot tokens) stay owner/global.
  if ((write && p === '/api/whatsapp-provider') ||
      (method === 'PUT' &&
       /^\/api\/evolution\/instances\/[^/]+\/owner$/.test(p))) {
    return 'settings.bots';
  }
  if (/^\/api\/settings\/(sendgrid|telegram)(?:\/|$)/.test(p)) {
    return 'settings.credentials';
  }
  if (write && /^\/api\/integrations(?:\/|$)/.test(p)) {
    return 'settings.integrations';
  }
  return null;
}

export function validateActionPermissions(actions, modulePermissions) {
  if (!actions || typeof actions !== 'object' || Array.isArray(actions)) {
    return 'Permisos de acción inválidos';
  }
  const keys = Object.keys(actions);
  if (keys.length !== ACTION_PERMISSIONS.length ||
      keys.some(k => !ACTION_PERMISSIONS.includes(k) ||
        typeof actions[k] !== 'boolean')) {
    return 'Matriz de permisos de acción incompleta';
  }
  for (const key of ACTION_PERMISSIONS) {
    if (actions[key] &&
        modulePermissions?.[ACTION_PERMISSION_MODULE[key]]?.view !== true) {
      return 'El permiso ' + key +
        ' requiere ver el módulo ' + ACTION_PERMISSION_MODULE[key];
    }
  }
  if (actions['settings.permissions']) {
    return 'Solo el owner puede gestionar permisos';
  }
  // Branding is a global singleton today, not per-company: granting it
  // to a company user would change every company's identity.
  if (actions['settings.branding']) {
    return 'La identidad global solo la cambia el owner/admin global';
  }
  return null;
}

let permissionSchemaReady = null;
let permissionSchemaRetryAt = 0;
// Create the action-permission table on first use, like the follow-up
// schema repair, so deploying never silently ignores saved restrictions
// while the SQL is pending. Cached; a failure backs off for a minute and
// callers degrade to derived defaults / a clear 503 on save.
export function ensureUserPermissionSchema(queryFn) {
  if (permissionSchemaReady) return permissionSchemaReady;
  if (Date.now() < permissionSchemaRetryAt) return Promise.resolve(false);
  permissionSchemaReady = (async () => {
    try {
      await queryFn(`CREATE TABLE IF NOT EXISTS public.crm_user_action_permissions (
        company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        permission_key text NOT NULL,
        allowed boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (company_id,user_id,permission_key))`);
      await queryFn(`CREATE TABLE IF NOT EXISTS public.audit_logs (
        id bigserial PRIMARY KEY,
        company_id uuid REFERENCES public.companies(id),
        user_id uuid REFERENCES public.users(id),
        action text NOT NULL, entity_type text NOT NULL,
        entity_id uuid, details jsonb DEFAULT '{}',
        created_at timestamptz DEFAULT now())`);
      return true;
    } catch (error) {
      permissionSchemaRetryAt = Date.now() + 60000;
      permissionSchemaReady = null;
      if (error?.code === '42P01' || error?.code === '42703' ||
          error?.code === '42501') return false;
      throw error;
    }
  })();
  return permissionSchemaReady;
}

export async function loadUserPermissions(queryFn, user) {
  let moduleRows = [];
  let actionRows = [];
  try {
    moduleRows = (await queryFn(
      'SELECT module_key,can_view,can_create,can_edit,can_delete ' +
      'FROM public.crm_user_module_permissions ' +
      'WHERE company_id=$1 AND user_id=$2',
      [user.company_id, user.id])).rows;
  } catch (error) {
    if (error?.code !== '42P01' && error?.code !== '42703') throw error;
  }
  try {
    actionRows = (await queryFn(
      'SELECT permission_key,allowed ' +
      'FROM public.crm_user_action_permissions ' +
      'WHERE company_id=$1 AND user_id=$2',
      [user.company_id, user.id])).rows;
  } catch (error) {
    if (error?.code !== '42P01' && error?.code !== '42703') throw error;
  }
  const {permissions, configured} = resolvePermissions(user.role, moduleRows);
  const resolved = resolveActionPermissions(user.role, permissions, actionRows);
  return {permissions, configured, actions: resolved.actions,
    actionsConfigured: resolved.configured,
    configuredKeys: resolved.configuredKeys};
}
