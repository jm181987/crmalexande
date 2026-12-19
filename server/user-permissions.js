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
    // An agent works his assigned chats and the day-to-day modules.
    // No settings/campaigns/automation/reviews administration.
    for (const k of ['dashboard', 'conversations', 'contacts',
      'opportunities', 'calendar', 'tasks', 'inventory']) out[k] = use();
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
