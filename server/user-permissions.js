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
  if (/^\/api\/(campaign|campaigns|email-campaign|email-images|quote-followups)(?:\/|$)/.test(p)) {
    return 'campaigns';
  }
  if (/^\/api\/smart-lists(?:\/|$)/.test(p)) return 'contacts';
  if (/^\/api\/inventory(?:\/|$)|^\/api\/inventory-images\//.test(p)) {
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
