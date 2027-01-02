// Official WhatsApp (Meta Cloud API) configuration from Zarko:
// owner-only routes proxying the KNJ whatsapp-channel contract with the
// credential the company already saved for messaging. The Meta token is
// forwarded to KNJ once, never stored in Zarko and never returned.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.KNJPRO_ENABLED = 'true';

const {createKnjproClient, validateWhatsappOfficial, normalizeWhatsappChannel} =
  await import('../server/knjpro.js');
const {registerKnjproAdmin} = await import('../server/knjpro-admin.js');

const KNJ_TOKEN = 'a'.repeat(64);
const META_TOKEN = 'EAAmeta-token-value-that-must-not-leak-1234567890';
const owner = {id: 'owner-1', role: 'owner', company_id: 'crm-1'};
const manager = {id: 'mgr-1', role: 'manager', company_id: 'crm-1'};
const agent = {id: 'agent-1', role: 'agent', company_id: 'crm-1'};

const channelBaileys = {provider: 'baileys', connected: false,
  verified_number: null, verified_name: null, last_test_at: null,
  last_error: null, webhook_url: 'https://bots.example.com/hook/3',
  verify_token: 'verify-abc', has_credentials: false};
const channelOfficial = {provider: 'official', connected: true,
  verified_number: '+59894920949', verified_name: 'Zarko CRM',
  last_test_at: '2027-01-02T00:00:00.000Z', last_error: null,
  webhook_url: 'https://bots.example.com/hook/3',
  verify_token: 'verify-abc', has_credentials: true,
  // Even if KNJ echoed credentials, they must never reach the browser.
  access_token: META_TOKEN, app_secret: 'shh'};

function harness({cfg, clientImpl, serverEnabled = true} = {}) {
  const calls = [], audit = [], queries = [];
  const routes = {}, app = {};
  for (const m of ['get', 'put', 'post', 'patch', 'delete'])
    app[m] = (path, ...handlers) => { routes[m + ' ' + path] = handlers; };
  const client = {
    whatsappChannel: async id => { calls.push(['get', id]); return channelBaileys; },
    connectWhatsappOfficial: async (id, body) => {
      calls.push(['official', id, body]); return channelOfficial; },
    testWhatsappChannel: async id => { calls.push(['test', id]); return channelOfficial; },
    disconnectWhatsappChannel: async id => {
      calls.push(['disconnect', id]); return channelBaileys; },
    ...(clientImpl || {})
  };
  registerKnjproAdmin(app, (req, res, next) => next(), {
    queryFn: async (sql, params = []) => {
      queries.push([sql, params]);
      if (/INSERT INTO public\.crm_knjpro_config_audit/.test(sql)) {
        audit.push({action: params[14], provider: params[17], params});
        return {rowCount: 1, rows: []};
      }
      if (/FROM public\.crm_platform_admins/.test(sql))
        return {rowCount: 0, rows: []};
      throw new Error('unexpected SQL: ' + sql.slice(0, 80));
    },
    companyConfig: async () => cfg === undefined
      ? {enabled: true, token: KNJ_TOKEN, instance_id: '3', bot_id: '3',
         knj_company_id: '2', key_scope: 'company'}
      : cfg,
    createClient: ({token}) => {
      assert.equal(token, KNJ_TOKEN, 'reuses the saved KNJ credential');
      return client;
    },
    encrypt: t => 'enc:' + t,
    decrypt: s => String(s).replace(/^enc:/, ''),
    fetchOptions: async () => ({companies: [], bots: [], instances: []}),
    serverEnabled: () => serverEnabled,
    syncHistory: async () => ({conversations: 0, messages: 0, stored: 0}),
    messagingReady: c => !!c?.enabled && !!c?.token && !!c?.instance_id,
    webhookReady: c => !!c?.webhook_secret
  });
  async function call(key, user, body = {}) {
    const req = {user, body, query: {}, headers: {}};
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const res = {statusCode: 200, body: null,
      set() { return this; }, setHeader() { return this; },
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; finish(); return this; },
      type() { return this; },
      send(b) { this.body = b; finish(); return this; }};
    const handlers = routes[key];
    assert.ok(handlers, 'route registered: ' + key);
    let i = 0;
    const next = () => {
      const h = handlers[i++];
      if (h) Promise.resolve(h(req, res, next)).catch(finish);
    };
    next();
    await done;
    return res;
  }
  return {call, calls, audit, queries};
}

const ROUTES = [
  ['get /api/knjpro/whatsapp-channel', {}],
  ['post /api/knjpro/whatsapp-channel/official',
    {access_token: META_TOKEN, phone_number_id: '123456789012345'}],
  ['post /api/knjpro/whatsapp-channel/test', {}],
  ['post /api/knjpro/whatsapp-channel/disconnect', {confirm: true}]
];

test('manager and agent get 403 on every whatsapp-channel route, KNJ untouched', async () => {
  const h = harness();
  for (const user of [manager, agent]) {
    for (const [route, body] of ROUTES) {
      const r = await h.call(route, user, body);
      assert.equal(r.statusCode, 403, user.role + ' ' + route);
      assert.equal(r.body.code, 'forbidden');
      assert.ok(!JSON.stringify(r.body).includes(META_TOKEN));
    }
  }
  assert.deepEqual(h.calls, [], 'no KNJ call for non-owners');
});

test('owner reads honest state: provider, webhook data, no credentials', async () => {
  const h = harness();
  const r = await h.call('get /api/knjpro/whatsapp-channel', owner);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.state, 'ok');
  assert.equal(r.body.provider, 'baileys');
  assert.equal(r.body.connected, false);
  assert.equal(r.body.webhook_url, 'https://bots.example.com/hook/3');
  assert.equal(r.body.verify_token, 'verify-abc');
  assert.equal(r.body.has_credentials, false);
  assert.deepEqual(h.calls, [['get', '3']], 'saved instance_id is used');
});

test('connect forwards only known fields to KNJ and never returns or stores the Meta token', async () => {
  const h = harness();
  const r = await h.call('post /api/knjpro/whatsapp-channel/official', owner, {
    access_token: META_TOKEN, phone_number_id: '123456789012345',
    waba_id: '987654321', app_secret: 'app-secret-value',
    unexpected: 'drop-me', company_id: 'other-company'});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'ok');
  assert.equal(r.body.provider, 'official');
  assert.equal(r.body.connected, true);
  assert.equal(r.body.verified_number, '+59894920949');
  assert.equal(r.body.verified_name, 'Zarko CRM');
  assert.ok(!JSON.stringify(r.body).includes(META_TOKEN), 'token never returned');
  assert.ok(!JSON.stringify(r.body).includes('app-secret-value'));
  assert.deepEqual(h.calls, [['official', '3', {
    access_token: META_TOKEN, phone_number_id: '123456789012345',
    waba_id: '987654321', app_secret: 'app-secret-value'}]]);
  // Nothing was written to any Zarko table except the audit row, and the
  // audit row carries no token either.
  for (const [sql, params] of h.queries) {
    assert.match(sql, /crm_knjpro_config_audit/);
    assert.ok(!JSON.stringify(params).includes(META_TOKEN), 'audit has no token');
  }
  assert.equal(h.audit[0].action, 'whatsapp_official_connect');
  assert.equal(h.audit[0].provider, 'official');
});

test('paste-all alone is accepted and forwarded as paste_all', async () => {
  const h = harness();
  const r = await h.call('post /api/knjpro/whatsapp-channel/official', owner,
    {paste_all: 'Access token: ' + META_TOKEN + '\nPhone number ID: 123456789012345'});
  assert.equal(r.statusCode, 200);
  assert.equal(h.calls[0][2].paste_all.includes(META_TOKEN), true);
  assert.ok(!JSON.stringify(r.body).includes(META_TOKEN));
});

test('half a config is a 400 before KNJ is called', async () => {
  const h = harness();
  for (const body of [{}, {access_token: META_TOKEN},
      {phone_number_id: '123456789012345'},
      {access_token: 'short', phone_number_id: '123456789012345'},
      {access_token: META_TOKEN, phone_number_id: 'not-numeric'}]) {
    const r = await h.call('post /api/knjpro/whatsapp-channel/official', owner, body);
    assert.equal(r.statusCode, 400, JSON.stringify(body));
    assert.ok(!JSON.stringify(r.body).includes(META_TOKEN));
  }
  assert.deepEqual(h.calls, []);
});

test('test and disconnect (with confirmation) proxy the contract', async () => {
  const h = harness();
  let r = await h.call('post /api/knjpro/whatsapp-channel/test', owner);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.connected, true);
  r = await h.call('post /api/knjpro/whatsapp-channel/disconnect', owner, {});
  assert.equal(r.statusCode, 400, 'disconnect needs explicit confirmation');
  r = await h.call('post /api/knjpro/whatsapp-channel/disconnect', owner,
    {confirm: true});
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.provider, 'baileys');
  assert.deepEqual(h.calls.map(c => c[0]), ['test', 'disconnect']);
  assert.equal(h.audit.at(-1).action, 'whatsapp_channel_disconnect');
});

test('missing KNJ credential/instance is an explicit actionable state', async () => {
  const cases = [
    [{cfg: null}, 'company_disabled'],
    [{cfg: {enabled: false, token: KNJ_TOKEN, instance_id: '3'}}, 'company_disabled'],
    [{cfg: {enabled: true, token: null, instance_id: '3'}}, 'missing_token'],
    [{cfg: {enabled: true, token: KNJ_TOKEN, instance_id: null}}, 'missing_instance'],
    [{serverEnabled: false}, 'knjpro_disabled']
  ];
  for (const [opts, reason] of cases) {
    const h = harness(opts);
    const r = await h.call('get /api/knjpro/whatsapp-channel', owner);
    assert.equal(r.statusCode, 200, reason);
    assert.equal(r.body.state, 'not_configured');
    assert.equal(r.body.reason, reason);
    const w = await h.call('post /api/knjpro/whatsapp-channel/official', owner,
      {access_token: META_TOKEN, phone_number_id: '123456789012345'});
    assert.equal(w.statusCode, 503, reason);
    assert.equal(w.body.state, 'not_configured');
    assert.deepEqual(h.calls, [], 'KNJ not called without config: ' + reason);
  }
});

test('KNJ unreachable / rejecting maps to clear codes, never a bare error', async () => {
  const boom = (status, knjCode) => async () => {
    const e = new Error('KNJ request failed'); e.status = status;
    if (knjCode) e.knjCode = knjCode; throw e;
  };
  const cases = [
    [async () => { throw new Error('fetch failed'); }, 502, 'knj_unreachable'],
    [boom(503), 502, 'knj_unreachable'],
    [boom(401), 502, 'knj_unauthorized'],
    [boom(404), 502, 'knj_channel_unavailable'],
    [boom(422, 'meta_token_invalid'), 422, 'meta_token_invalid'],
    [boom(429), 429, 'RATE_LIMITED']
  ];
  for (const [impl, status, code] of cases) {
    const h = harness({clientImpl: {whatsappChannel: impl}});
    const r = await h.call('get /api/knjpro/whatsapp-channel', owner);
    assert.equal(r.statusCode, status, code);
    assert.equal(r.body.code, code);
    assert.ok(r.body.error.length > 10);
  }
});

test('client hits the exact KNJ contract paths with the saved credential', async () => {
  const seen = [];
  const client = createKnjproClient({token: KNJ_TOKEN,
    fetchImpl: async (url, opts) => {
      seen.push([url, opts.method, opts.headers.Authorization,
        opts.body ? JSON.parse(opts.body) : null]);
      return {ok: true, status: 200,
        headers: {get: () => 'application/json'},
        json: async () => channelOfficial,
        clone() { return this; }};
    }});
  await client.whatsappChannel('3');
  await client.connectWhatsappOfficial('3',
    {access_token: META_TOKEN, phone_number_id: '123456789012345'});
  await client.testWhatsappChannel('3');
  await client.disconnectWhatsappChannel('3');
  const base = 'https://bots.knjpro.site/api/v1/admin/instances/3/whatsapp-channel';
  assert.deepEqual(seen.map(s => [s[0], s[1]]), [
    [base, 'GET'], [base + '/official', 'POST'],
    [base + '/test', 'POST'], [base + '/disconnect', 'POST']]);
  assert.ok(seen.every(s => s[2] === 'Bearer ' + KNJ_TOKEN));
  assert.deepEqual(seen[1][3],
    {access_token: META_TOKEN, phone_number_id: '123456789012345'});
});

test('validate/normalize helpers whitelist the shape', () => {
  assert.deepEqual(validateWhatsappOfficial(
    {paste_all: '  todo junto  ', evil: 1}), {paste_all: 'todo junto'});
  assert.throws(() => validateWhatsappOfficial({access_token: META_TOKEN}),
    TypeError);
  const clean = normalizeWhatsappChannel({data: channelOfficial});
  assert.equal(clean.provider, 'official');
  assert.ok(!('access_token' in clean) && !('app_secret' in clean));
  assert.equal(normalizeWhatsappChannel({provider: 'weird'}).provider, null);
  assert.deepEqual(normalizeWhatsappChannel({last_error: 'boom'}).last_error,
    {code: null, message: 'boom'});
});

test('panel is owner-gated in the UI and keeps the 4-step full-width flow', async () => {
  const main = await readFile(new URL('../src/main.jsx', import.meta.url), 'utf8');
  assert.match(main,
    /tab==='integrations'&&user\.role==='owner'&&<WhatsappOfficialPanel/);
  const panel = await readFile(
    new URL('../src/whatsapp-official-panel.jsx', import.meta.url), 'utf8');
  for (const needle of ['wa-dev-console', 'wa-settings', '2494650774402155',
      'copyKnjKeyVerified', 'Copiado ✓', 'Cole tudo junto', 'Pegá acá',
      'target="_blank"', 'rel="noopener noreferrer"'])
    assert.ok(panel.includes(needle), 'panel includes ' + needle);
  const css = await readFile(
    new URL('../src/whatsapp-official-panel.css', import.meta.url), 'utf8');
  assert.match(css, /\.waof-panel\{width:100%/);
  assert.match(css, /min-height:52px/);
  assert.match(css, /@media \(max-width:640px\)/);
});
