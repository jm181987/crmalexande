import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
process.env.KNJPRO_ENABLED = 'true';
process.env.PUBLIC_APP_URL = 'https://crm.example.com';
const {fetchKnjproOptions} = await import('../server/knjpro.js');
const {registerKnjproAdmin} = await import('../server/knjpro-admin.js');
const GLOBAL = 'a'.repeat(64);
const COMPANIES = [{id: '2', name: 'Zarko CRM', status: 'active'}, {id: '3', name: 'Barão Free Shop', status: 'active'}];
const BOTS = [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'},
  {id: '4', company_id: '3', name: 'Barão Free Shop - Atendimento', runtime_status: 'connected'}];

function harness(remote = {}) {
  const settings = new Map(), calls = [], webhooks = new Map(Object.entries(remote));
  settings.set('crm-zarko', {company_id: 'crm-zarko', knj_company_id: '2', bot_id: '3',
    instance_id: '3', api_token_encrypted: 'enc:' + GLOBAL, enabled: true,
    webhook_url: 'https://crm.example.com/api/webhooks/knjpro',
    webhook_secret_encrypted: 'enc:' + 'z'.repeat(32), key_scope: 'global'});
  const queryFn = async (sql, params = []) => {
    if (/crm_platform_admins/.test(sql)) return {rowCount: params[0] === 'admin-global' ? 1 : 0, rows: [{}]};
    if (/SELECT webhook_url FROM/.test(sql)) return {rowCount: 0, rows: []};
    if (/crm_knjpro_config_audit/.test(sql)) return {rowCount: 1, rows: []};
    if (/company_id<>\$1/.test(sql)) {
      const rows = [...settings.values()].filter(r => r.company_id !== params[0] &&
        ((params[1] && String(r.bot_id) === String(params[1])) ||
         (params[2] && String(r.instance_id) === String(params[2]))));
      return {rowCount: rows.length, rows};
    }
    if (/INSERT INTO public\.crm_knjpro_settings/.test(sql)) {
      settings.set(params[0], {company_id: params[0], knj_company_id: params[1], bot_id: params[2],
        instance_id: params[3], api_token_encrypted: params[4], enabled: params[5],
        webhook_url: params[6], webhook_secret_encrypted: params[7]});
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
    throw new Error('unexpected SQL ' + sql.slice(0, 60));
  };
  const companyConfig = async id => { const r = settings.get(id); return r && {
    source: 'db', enabled: r.enabled, knj_company_id: r.knj_company_id, bot_id: r.bot_id,
    instance_id: r.instance_id, token: r.api_token_encrypted?.replace(/^enc:/, ''),
    webhook_url: r.webhook_url, webhook_secret: r.webhook_secret_encrypted?.replace(/^enc:/, ''),
    key_scope: r.key_scope}; };
  const createClient = ({token}) => ({
    permissions: async () => { throw Object.assign(new Error('403'), {status: 403}); },
    companies: async () => ({data: token === GLOBAL ? COMPANIES : []}),
    bots: async () => ({data: token === GLOBAL ? BOTS : []}),
    instances: async () => ({data: BOTS}),
    getWebhook: async id => { calls.push(['getWebhook', id]);
      return {data: webhooks.get(String(id)) || null}; },
    setWebhook: async (id, wh) => { calls.push(['setWebhook', id, wh]);
      webhooks.set(String(id), {url: wh.url, events: wh.events, enabled: true});
      return {data: webhooks.get(String(id))}; }
  });
  const routes = {}, app = {};
  for (const m of ['get', 'put', 'post', 'patch', 'delete'])
    app[m] = (path, ...h) => { routes[m + ' ' + path] = h; };
  registerKnjproAdmin(app, (req, res, next) => next(), {queryFn, companyConfig, createClient,
    encrypt: t => 'enc:' + t, decrypt: s => String(s).replace(/^enc:/, ''),
    fetchOptions: fetchKnjproOptions, serverEnabled: () => true,
    syncHistory: async () => ({conversations: 1, stored: 2}),
    messagingReady: c => !!c?.enabled, webhookReady: c => !!c?.webhook_secret});
  async function call(user, body) {
    const req = {user, body, query: {}, headers: {}};
    let finish; const res = {statusCode: 200, body: null, set() { return this; },
      setHeader() { return this; }, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; finish?.(); return this; }};
    const handlers = routes['put /api/knjpro/config'];
    await new Promise((resolve, reject) => { finish = resolve; let i = 0;
      const next = () => { const h = handlers[i++]; if (!h) return resolve();
        Promise.resolve(h(req, res, next)).then(() => { if (res.body) resolve(); }, reject); };
      next(); });
    return res;
  }
  return {call, settings, calls, webhooks};
}
const admin = {id: 'admin-global', role: 'owner', company_id: 'crm-barao',
  home_company_id: 'crm-home', support_mode: true};
const saveBarao = {confirm: true, api_token: GLOBAL, knj_company_id: '3', bot_id: '4',
  instance_id: '4', enabled: true};

test('saving Barão bot 4 registers webhook automatically, re-save does not duplicate', async () => {
  const h = harness();
  const zarko = {...h.settings.get('crm-zarko')};
  let r = await h.call(admin, saveBarao);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.webhook_auto.status, 'registered');
  assert.equal(r.body.webhook_pending, false);
  const set = h.calls.filter(c => c[0] === 'setWebhook');
  assert.equal(set.length, 1);
  assert.equal(set[0][1], '4');
  assert.equal(set[0][2].url, 'https://crm.example.com/api/webhooks/knjpro');
  assert.deepEqual(set[0][2].events, ['message.received', 'message.sent', 'message.status', 'message.reaction', 'message.edited', 'message.deleted', 'appointment.created', 'appointment.updated', 'appointment.cancelled']);
  assert.ok(set[0][2].secret.length >= 32);
  assert.ok(!JSON.stringify(r.body).includes(set[0][2].secret), 'secret never returned');
  assert.equal(h.settings.get('crm-barao').webhook_secret_encrypted, 'enc:' + set[0][2].secret);
  // Re-save same selection: already correct remotely, no second registration.
  r = await h.call(admin, {...saveBarao, api_token: undefined});
  assert.equal(r.body.webhook_auto.status, 'already_registered');
  assert.equal(h.calls.filter(c => c[0] === 'setWebhook').length, 1);
  assert.deepEqual(h.settings.get('crm-zarko'), zarko, 'other company untouched');
});

test('different remote webhook is never overwritten; config still saved', async () => {
  const h = harness({'4': {url: 'https://other.example.com/hook',
    events: ['message.received'], enabled: true}});
  const r = await h.call(admin, saveBarao);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.saved, true);
  assert.equal(r.body.webhook_auto.status, 'conflict');
  assert.equal(r.body.webhook_pending, true);
  assert.equal(h.calls.filter(c => c[0] === 'setWebhook').length, 0);
  assert.equal(h.webhooks.get('4').url, 'https://other.example.com/hook');
});
