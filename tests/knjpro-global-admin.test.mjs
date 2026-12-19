import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
process.env.KNJPRO_ENABLED = 'true';
process.env.PUBLIC_APP_URL = 'https://crm.example.com';
const {fetchKnjproOptions} = await import('../server/knjpro.js');
const {registerKnjproAdmin} = await import('../server/knjpro-admin.js');

const GLOBAL = 'a'.repeat(64);
const COMPANIES = [{id: '2', name: 'Zarko CRM', status: 'active'},
  {id: '3', name: 'Barão Free Shop', status: 'active'}];
const BOTS = [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'},
  {id: '4', company_id: '3', name: 'Barão Free Shop - Atendimento', runtime_status: 'connected'}];

function harness() {
  const settings = new Map(), audit = [], calls = [];
  const platformAdmins = new Set(['admin-global']);
  const users = {'admin-global': {name: 'Jorge Admin', email: 'admin@example.com'},
    'owner-barao': {name: 'Owner Barão', email: 'barao@example.com'},
    'owner-zarko': {name: 'Owner Zarko', email: 'zarko@example.com'}};
  // Zarko already configured with Mathias/bot 3: must never be touched.
  settings.set('crm-zarko', {company_id: 'crm-zarko', knj_company_id: '2',
    bot_id: '3', instance_id: '3', api_token_encrypted: 'enc:' + GLOBAL,
    enabled: true, webhook_url: null, webhook_secret_encrypted: null,
    key_scope: 'global', knj_company_name: 'Zarko CRM', bot_name: 'Mathias',
    configured_by: 'owner-zarko', configured_actor_mode: 'owner',
    configured_at: new Date().toISOString()});
  const queryFn = async (sql, params = []) => {
    if (/FROM public\.crm_platform_admins/.test(sql)) {
      const ok = platformAdmins.has(params[0]);
      return {rowCount: ok ? 1 : 0, rows: ok ? [{'?column?': 1}] : []};
    }
    if (/SELECT webhook_url FROM/.test(sql)) return {rowCount: 0, rows: []};
    if (/FROM public\.crm_knjpro_config_audit/.test(sql)) {
      const rows = audit.filter(a => a.company_id === params[0]).slice(-1)
        .map(a => ({...a, configured_at: a.created_at,
          configured_by_name: users[a.configured_by]?.name || null,
          configured_by_email: users[a.configured_by]?.email || null}));
      return {rowCount: rows.length, rows};
    }
    if (/INSERT INTO public\.crm_knjpro_config_audit/.test(sql)) {
      audit.push({company_id: params[0], configured_by: params[1],
        knj_company_id: params[2], bot_id: params[3], instance_id: params[4],
        knj_company_name: params[5], bot_name: params[6], key_scope: params[7],
        visible_company_count: params[8], enabled: params[9],
        token_replaced: params[10], action: params[14], actor_mode: params[15],
        actor_home_company_id: params[16], provider: params[17],
        created_at: new Date().toISOString()});
      return {rowCount: 1, rows: []};
    }
    if (/company_id<>\$1/.test(sql)) {
      const rows = [...settings.values()].filter(r => r.company_id !== params[0] &&
        ((params[1] && String(r.bot_id) === String(params[1])) ||
         (params[2] && String(r.instance_id) === String(params[2]))));
      return {rowCount: rows.length, rows};
    }
    if (/INSERT INTO public\.crm_knjpro_settings/.test(sql)) {
      settings.set(params[0], {company_id: params[0], knj_company_id: params[1],
        bot_id: params[2], instance_id: params[3], api_token_encrypted: params[4],
        enabled: params[5], webhook_url: params[6],
        webhook_secret_encrypted: params[7], commercial_phone: params[8],
        key_scope: params[9], knj_company_name: params[10], bot_name: params[11],
        configured_by: params[12], configured_actor_mode: params[13],
        configured_at: new Date().toISOString()});
      return {rowCount: 1, rows: []};
    }
    if (/UPDATE public\.crm_knjpro_settings SET webhook_url/.test(sql)) {
      const row = settings.get(params[0]);
      if (row) { row.webhook_url = params[1]; row.webhook_secret_encrypted = params[2]; }
      return {rowCount: row ? 1 : 0, rows: []};
    }
    if (/FROM public\.crm_knjpro_settings WHERE company_id=\$1/.test(sql)) {
      const row = settings.get(params[0]);
      return {rowCount: row ? 1 : 0, rows: row ? [row] : []};
    }
    throw new Error('unexpected SQL: ' + sql.slice(0, 80));
  };
  const companyConfig = async companyId => {
    const row = settings.get(companyId);
    if (!row) return null;
    return {source: 'db', enabled: row.enabled,
      knj_company_id: row.knj_company_id, bot_id: row.bot_id,
      instance_id: row.instance_id,
      token: row.api_token_encrypted?.replace(/^enc:/, '') || null,
      webhook_url: row.webhook_url,
      webhook_secret: row.webhook_secret_encrypted?.replace(/^enc:/, '') || null,
      key_scope: row.key_scope, knj_company_name: row.knj_company_name,
      bot_name: row.bot_name, configured_by: row.configured_by,
      configured_actor_mode: row.configured_actor_mode,
      configured_at: row.configured_at};
  };
  const createClient = ({token}) => ({
    permissions: async () => { throw Object.assign(new Error('HTTP 403'), {status: 403}); },
    companies: async () => ({data: token === GLOBAL ? COMPANIES : [], pagination: {next_after: null}}),
    bots: async () => ({data: token === GLOBAL ? BOTS : [], pagination: {next_after: null}}),
    instances: async () => ({data: BOTS.map(b => ({...b})), pagination: {next_after: null}}),
    instance: async id => { calls.push(['instance', id]);
      return {data: {id, runtime_status: 'connected'}}; },
    settings: async botId => { calls.push(['settings', botId]);
      return {data: {ai_enabled: true}}; },
    setWebhook: async instanceId => { calls.push(['setWebhook', instanceId]);
      return {data: {enabled: true}}; },
    getWebhook: async instanceId => { calls.push(['getWebhook', instanceId]);
      return {data: null}; }
  });
  const routes = {}, app = {};
  for (const m of ['get', 'put', 'post', 'patch', 'delete'])
    app[m] = (path, ...handlers) => { routes[m + ' ' + path] = handlers; };
  registerKnjproAdmin(app, (req, res, next) => next(), {
    queryFn, companyConfig, createClient,
    encrypt: t => 'enc:' + t, decrypt: s => String(s).replace(/^enc:/, ''),
    fetchOptions: fetchKnjproOptions, serverEnabled: () => true,
    syncHistory: async (companyId, {cfg}) => { calls.push(['syncHistory', companyId, cfg.instance_id]);
      return {conversations: 5, messages: 40, stored: 40}; },
    messagingReady: cfg => !!cfg?.enabled && !!cfg?.token && !!cfg?.instance_id,
    webhookReady: cfg => !!cfg?.enabled && !!cfg?.webhook_secret});
  async function call(key, user, body = {}, query = {}) {
    const req = {user, body, query};
    let finish;
    const res = {statusCode: 200, body: null,
      set() { return this; }, setHeader() { return this; },
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; finish?.(); return this; },
      type() { return this; }, send(b) { this.body = b; finish?.(); return this; }};
    const handlers = routes[key];
    await new Promise((resolve, reject) => {
      finish = resolve;
      let i = 0;
      const next = () => { const h = handlers[i++];
        if (!h) return resolve();
        Promise.resolve(h(req, res, next)).then(() => {
          if (res.body !== null) resolve(); }, reject); };
      next();
    });
    return res;
  }
  return {call, settings, audit, calls};
}

// Global admin whose home company is crm-home, in support mode on Barão.
// Auth transforms the role to owner on the active company.
const globalAdminOnBarao = {id: 'admin-global', role: 'owner',
  company_id: 'crm-barao', home_company_id: 'crm-home', support_mode: true};
const ownerBarao = {id: 'owner-barao', role: 'owner', company_id: 'crm-barao'};

test('global admin in support configures Barão end to end, audited, Zarko untouched', async () => {
  const h = harness();
  const zarkoBefore = {...h.settings.get('crm-zarko')};
  // Sees the (empty) Barão config and is told he acts as global admin.
  let r = await h.call('get /api/knjpro/config', globalAdminOnBarao);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.configured, false);
  assert.equal(r.body.actor.mode, 'global_admin_support');
  assert.equal(r.body.actor.company_id, 'crm-barao');
  assert.equal(r.body.actor.home_company_id, 'crm-home');
  // Saves token, selectors list every KNJ company, picks Barão/bot 4.
  r = await h.call('put /api/knjpro/config', globalAdminOnBarao,
    {confirm: true, api_token: GLOBAL, enabled: false});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.actor.mode, 'global_admin_support');
  assert.ok(!JSON.stringify(r.body).includes(GLOBAL), 'token never returned');
  r = await h.call('get /api/knjpro/options', globalAdminOnBarao);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.companies.map(c => c.id), ['2', '3']);
  assert.deepEqual(r.body.bots.map(b => b.id), ['3', '4']);
  r = await h.call('put /api/knjpro/config', globalAdminOnBarao,
    {confirm: true, knj_company_id: '3', bot_id: '4', instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.knj_company_name, 'Barão Free Shop');
  assert.equal(r.body.audited, true);
  // Configuring a new company imports chats and registers webhook automatically.
  assert.deepEqual(r.body.history_sync, {conversations: 5, messages: 40, stored: 40});
  assert.equal(r.body.webhook_auto.status, 'registered');
  assert.equal(r.body.webhook_pending, false);
  // Registers the webhook and checks status/settings on Barão instance 4.
  r = await h.call('put /api/knjpro/webhook', globalAdminOnBarao,
    {confirm: true, url: 'https://crm.example.com/api/webhooks/knjpro',
     secret: 's'.repeat(32), events: ['message.received', 'message.sent']});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.actor.mode, 'global_admin_support');
  await h.call('get /api/knjpro/status', globalAdminOnBarao);
  await h.call('get /api/knjpro/settings', globalAdminOnBarao);
  assert.deepEqual(h.calls, [['syncHistory', 'crm-barao', '4'], ['getWebhook', '4'], ['setWebhook', '4'], ['setWebhook', '4'], ['instance', '4'], ['settings', '4']]);
  // Audit: clear actor + mode + home company, only for Barão, no token.
  const baraoAudit = h.audit.filter(a => a.company_id === 'crm-barao');
  assert.ok(baraoAudit.length >= 3);
  for (const a of baraoAudit) {
    assert.equal(a.configured_by, 'admin-global');
    assert.equal(a.actor_mode, 'global_admin_support');
    assert.equal(a.actor_home_company_id, 'crm-home');
    assert.ok(!JSON.stringify(a).includes(GLOBAL));
  }
  assert.deepEqual(baraoAudit.map(a => a.action),
    ['config_save', 'config_save', 'webhook_register_auto', 'webhook_register']);
  assert.equal(h.settings.get('crm-barao').configured_actor_mode, 'global_admin_support');
  // Panel audit line data: who + mode visible on Barão config.
  r = await h.call('get /api/knjpro/config', globalAdminOnBarao);
  assert.equal(r.body.audit.configured_by_name, 'Jorge Admin');
  assert.equal(r.body.audit.actor_mode, 'global_admin_support');
  assert.equal(r.body.audit.action, 'webhook_register');
  // Isolation: Zarko row and its audit untouched, token not leaked there.
  assert.deepEqual(h.settings.get('crm-zarko'), zarkoBefore);
  assert.equal(h.audit.filter(a => a.company_id === 'crm-zarko').length, 0);
});

test('agent/manager and unverified support stay blocked; owner still works', async () => {
  const h = harness();
  await h.call('put /api/knjpro/config', globalAdminOnBarao,
    {confirm: true, api_token: GLOBAL, knj_company_id: '3', bot_id: '4',
     instance_id: '4', enabled: true});
  for (const user of [
    {id: 'agent-1', role: 'agent', company_id: 'crm-barao'},
    {id: 'mgr-1', role: 'manager', company_id: 'crm-barao'},
    // Support flag without platform-admin membership: never trusted.
    {id: 'fake-support', role: 'owner', company_id: 'crm-barao',
     home_company_id: 'crm-home', support_mode: true},
    {id: 'admin-global', role: 'agent', company_id: 'crm-barao',
     home_company_id: 'crm-home', support_mode: true}]) {
    for (const [key, body] of [
      ['get /api/knjpro/config', {}], ['get /api/knjpro/options', {}],
      ['get /api/knjpro/status', {}],
      ['put /api/knjpro/config', {confirm: true, knj_company_id: '2', bot_id: '3',
        instance_id: '3', enabled: true}],
      ['put /api/knjpro/webhook', {confirm: true,
        url: 'https://crm.example.com/api/webhooks/knjpro',
        secret: 's'.repeat(32), events: ['message.received']}]]) {
      const r = await h.call(key, user, body);
      assert.equal(r.statusCode, 403, key + ' as ' + user.id + '/' + user.role);
      assert.ok(!JSON.stringify(r.body).includes(GLOBAL));
    }
  }
  assert.equal(h.settings.get('crm-barao').bot_id, '4', 'config untouched');
  // The Barão owner keeps full access, audited as owner.
  let r = await h.call('get /api/knjpro/config', ownerBarao);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.actor.mode, 'owner');
  r = await h.call('put /api/knjpro/config', ownerBarao,
    {confirm: true, knj_company_id: '3', bot_id: '4', instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  const last = h.audit.at(-1);
  assert.equal(last.configured_by, 'owner-barao');
  assert.equal(last.actor_mode, 'owner');
  assert.equal(last.company_id, 'crm-barao');
  // Zarko still untouched.
  assert.equal(h.settings.get('crm-zarko').bot_id, '3');
  assert.equal(h.audit.filter(a => a.company_id === 'crm-zarko').length, 0);
});
