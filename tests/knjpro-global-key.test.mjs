import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
process.env.KNJPRO_ENABLED = 'true';
process.env.PUBLIC_APP_URL = 'https://crm.example.com';
const {fetchKnjproOptions, detectKnjproKeyScope, validateKnjproSelection} =
  await import('../server/knjpro.js');
const {registerKnjproAdmin} = await import('../server/knjpro-admin.js');
const {sendKnjproMessage, configByInstance, knjproOperationTarget} =
  await import('../server/knjpro-messaging.js');

const GLOBAL = 'a'.repeat(64);
const LIMITED = 'b'.repeat(64);
// Fixture: Zarko = KNJ company 2 / Mathias bot 3; Barão = bot 4 (company 5
// in this fixture). A global key sees both; a limited key only Zarko.
const COMPANIES = [{id: '2', name: 'Zarko CRM', status: 'active'},
  {id: '5', name: 'Barão', status: 'active'}];
const BOTS = [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'},
  {id: '4', company_id: '5', name: 'Barão Bot', runtime_status: 'connected'}];

function fakeKnj(calls) {
  return ({token}) => {
    const global = token === GLOBAL;
    const companies = global ? COMPANIES : COMPANIES.slice(0, 1);
    const bots = global ? BOTS : BOTS.slice(0, 1);
    return {
      permissions: async () => { throw Object.assign(new Error('HTTP 403'), {status: 403}); },
      companies: async () => ({data: companies, pagination: {next_after: null}}),
      bots: async () => ({data: bots, pagination: {next_after: null}}),
      instances: async () => ({data: bots.map(b => ({...b})), pagination: {next_after: null}}),
      instance: async id => { calls.push(['instance', id]);
        return {data: {id, runtime_status: 'connected', phone: '59894920949'}}; },
      settings: async botId => { calls.push(['settings', botId]);
        return {data: {ai_enabled: true}}; },
      updateSettings: async (botId, patch) => { calls.push(['updateSettings', botId, patch]);
        return {data: {ai_enabled: patch.ai_enabled}}; },
      setWebhook: async (instanceId, webhook) => { calls.push(['setWebhook', instanceId]);
        return {data: {url: webhook.url, enabled: true}}; },
      getWebhook: async instanceId => { calls.push(['getWebhook', instanceId]);
        return {data: null}; },
      sendMessage: async (instanceId, message) => { calls.push(['sendMessage', instanceId, message.to]);
        return {data: {id: 99, status: 'sent'}}; }
    };
  };
}

function harness() {
  const settings = new Map(), audit = [], calls = [];
  const users = {'owner-a': {name: 'Owner A', email: 'a@example.com'},
    'owner-b': {name: 'Owner B', email: 'b@example.com'}};
  const queryFn = async (sql, params = []) => {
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
        token_replaced: params[10], created_at: new Date().toISOString()});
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
        configured_by: params[12], configured_at: new Date().toISOString()});
      return {rowCount: 1, rows: []};
    }
    if (/UPDATE public\.crm_knjpro_settings SET webhook_url/.test(sql)) {
      const row = settings.get(params[0]);
      if (row) { row.webhook_url = params[1]; row.webhook_secret_encrypted = params[2]; }
      return {rowCount: row ? 1 : 0, rows: []};
    }
    if (/crm_agent_area_rules/.test(sql)) {
      // Barão user-created active areas (cosméticos was never created).
      return {rowCount: 1, rows: [{area: 'Bazar', keywords: ['bazar'],
        enabled: true, priority: 10}]};
    }
    if (/FROM users/.test(sql) && /agent_area/.test(sql)) {
      return {rowCount: 1, rows: [{id: 'agent-ana', name: 'Ana Pérez',
        role: 'agent', is_active: true, agent_area: 'Bazar',
        agent_secondary_areas: []}]};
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
      commercial_phone: row.commercial_phone, key_scope: row.key_scope,
      knj_company_name: row.knj_company_name, bot_name: row.bot_name,
      configured_by: row.configured_by, configured_at: row.configured_at};
  };
  const routes = {}, app = {};
  for (const m of ['get', 'put', 'post', 'patch', 'delete'])
    app[m] = (path, ...handlers) => { routes[m + ' ' + path] = handlers; };
  registerKnjproAdmin(app, (req, res, next) => next(), {
    queryFn, companyConfig, createClient: fakeKnj(calls),
    encrypt: t => 'enc:' + t, decrypt: s => String(s).replace(/^enc:/, ''),
    fetchOptions: fetchKnjproOptions, serverEnabled: () => true,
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
  return {call, settings, audit, calls, companyConfig};
}

const ownerA = {id: 'owner-a', role: 'owner', company_id: 'crm-a'};
const ownerB = {id: 'owner-b', role: 'owner', company_id: 'crm-b'};

test('global key lists Zarko+Barão, choosing Barão/bot 4 saves and operates it', async () => {
  const h = harness();
  // Save the global token first (no selection yet), then selectors list all.
  let r = await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, api_token: GLOBAL, enabled: false});
  assert.equal(r.statusCode, 200);
  assert.ok(!JSON.stringify(r.body).includes(GLOBAL), 'token never returned');
  r = await h.call('get /api/knjpro/options', ownerA);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.companies.map(c => c.name), ['Zarko CRM', 'Barão']);
  assert.deepEqual(r.body.bots.map(b => b.id), ['3', '4']);
  assert.equal(r.body.key_scope, 'global');
  assert.equal(r.body.global_key, true);
  assert.equal(r.body.visible_company_count, 2);
  assert.ok(!JSON.stringify(r.body).includes(GLOBAL));
  // Choose Barão/bot 4 and save: configuration is taken.
  r = await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, knj_company_id: '5', bot_id: '4', instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.key_scope, 'global');
  assert.equal(r.body.knj_company_name, 'Barão');
  assert.equal(r.body.selection_verified, true);
  assert.equal(r.body.audited, true);
  // Audit visible to owner: who, when, which KNJ company/bot, scope.
  r = await h.call('get /api/knjpro/config', ownerA);
  assert.equal(r.body.knj_company_id, '5');
  assert.equal(r.body.bot_id, '4');
  assert.equal(r.body.global_key, true);
  assert.equal(r.body.audit.configured_by_name, 'Owner A');
  assert.equal(String(r.body.audit.knj_company_id), '5');
  assert.equal(String(r.body.audit.bot_id), '4');
  assert.equal(r.body.audit.key_scope, 'global');
  assert.ok(r.body.audit.configured_at);
  assert.ok(!JSON.stringify(r.body).includes(GLOBAL));
  // Status/settings/webhook/messaging all operate Barão instance/bot 4.
  await h.call('get /api/knjpro/status', ownerA);
  await h.call('get /api/knjpro/settings', ownerA);
  await h.call('patch /api/knjpro/settings', ownerA,
    {confirm: true, settings: {ai_enabled: false}});
  r = await h.call('put /api/knjpro/webhook', ownerA,
    {confirm: true, url: 'https://crm.example.com/api/webhooks/knjpro',
     secret: 's'.repeat(32), events: ['message.received', 'message.sent']});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  const cfg = await h.companyConfig('crm-a');
  assert.deepEqual(knjproOperationTarget(cfg),
    {knj_company_id: '5', bot_id: '4', instance_id: '4'});
  const client = fakeKnj(h.calls)({token: cfg.token});
  await sendKnjproMessage('crm-a', {to: '59894920949', type: 'text', text: 'Hola'},
    {cfg, client});
  // Saving KNJ config and settings syncs only active user-created
  // areas (routing_agents) to Barão bot 4; cosméticos is never pushed.
  const routingAgents = [{area: 'Bazar', agent_name: 'Ana Pérez',
    agent_id: 'agent-ana'}];
  assert.deepEqual(h.calls, [['getWebhook', '4'], ['setWebhook', '4'],
    ['updateSettings', '4',
      {conversation_settings: {routing_areas: ['Bazar'],
        routing_agents: routingAgents}}],
    ['instance', '4'], ['settings', '4'],
    ['updateSettings', '4', {ai_enabled: false,
      conversation_settings: {routing_areas: ['Bazar'],
        routing_agents: routingAgents}}],
    ['setWebhook', '4'],
    ['sendMessage', '4', '59894920949']]);
});

test('isolation: another CRM company cannot take Barão, operates only its own', async () => {
  const h = harness();
  await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, api_token: GLOBAL, knj_company_id: '5', bot_id: '4',
     instance_id: '4', enabled: true});
  // Owner B with the same global key cannot steal bot 4 (generic error,
  // the other CRM company is not named) and nothing is saved for B.
  let r = await h.call('put /api/knjpro/config', ownerB,
    {confirm: true, api_token: GLOBAL, knj_company_id: '5', bot_id: '4',
     instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'knjpro_already_claimed');
  assert.ok(!JSON.stringify(r.body).includes('crm-a'));
  assert.equal(h.settings.has('crm-b'), false);
  // B can take its own Zarko/Mathias bot 3; A keeps operating Barão 4.
  r = await h.call('put /api/knjpro/config', ownerB,
    {confirm: true, api_token: GLOBAL, knj_company_id: '2', bot_id: '3',
     instance_id: '3', enabled: true});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  await h.call('get /api/knjpro/status', ownerB);
  await h.call('get /api/knjpro/status', ownerA);
  const routingSync = botId => ['updateSettings', botId,
    {conversation_settings: {routing_areas: ['Bazar'], routing_agents: [
      {area: 'Bazar', agent_name: 'Ana Pérez', agent_id: 'agent-ana'}]}}];
  assert.deepEqual(h.calls, [['getWebhook', '4'], ['setWebhook', '4'],
    routingSync('4'), ['getWebhook', '3'], ['setWebhook', '3'],
    routingSync('3'), ['instance', '3'], ['instance', '4']]);
  // Mismatched company/bot (Zarko company + Barão bot) is rejected, A unchanged.
  r = await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, knj_company_id: '2', bot_id: '4', instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'knjpro_selection_mismatch');
  assert.equal(h.settings.get('crm-a').knj_company_id, '5');
  // Invisible KNJ company for the token is rejected too.
  r = await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, knj_company_id: '9', bot_id: '9', instance_id: '9', enabled: true});
  assert.equal(r.statusCode, 409);
  assert.equal(h.settings.get('crm-a').bot_id, '4');
});

test('non-owner (agent/manager/unverified support) cannot view or change KNJ config', async () => {
  const h = harness();
  await h.call('put /api/knjpro/config', ownerA,
    {confirm: true, api_token: GLOBAL, knj_company_id: '5', bot_id: '4',
     instance_id: '4', enabled: true});
  for (const user of [
    {id: 'agent-1', role: 'agent', company_id: 'crm-a'},
    {id: 'mgr-1', role: 'manager', company_id: 'crm-a'},
    {id: 'sup-1', role: 'owner', company_id: 'crm-a', support_mode: true}]) {
    for (const [key, body] of [
      ['get /api/knjpro/config', {}], ['get /api/knjpro/options', {}],
      ['put /api/knjpro/config', {confirm: true, knj_company_id: '2', bot_id: '3',
        instance_id: '3', enabled: true}]]) {
      const r = await h.call(key, user, body);
      assert.equal(r.statusCode, 403, key + ' as ' + user.role);
      assert.ok(!JSON.stringify(r.body).includes(GLOBAL));
    }
  }
  assert.equal(h.settings.get('crm-a').bot_id, '4', 'config untouched');
});

test('limited key keeps working: only its company, scope=company', async () => {
  const h = harness();
  let r = await h.call('put /api/knjpro/config', ownerB,
    {confirm: true, api_token: LIMITED, enabled: false});
  assert.equal(r.statusCode, 200);
  r = await h.call('get /api/knjpro/options', ownerB);
  assert.deepEqual(r.body.companies.map(c => c.id), ['2']);
  assert.deepEqual(r.body.bots.map(b => b.id), ['3']);
  assert.equal(r.body.key_scope, 'company');
  assert.equal(r.body.global_key, false);
  r = await h.call('put /api/knjpro/config', ownerB,
    {confirm: true, knj_company_id: '2', bot_id: '3', instance_id: '3', enabled: true});
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.key_scope, 'company');
  await h.call('get /api/knjpro/status', ownerB);
  assert.deepEqual(h.calls, [['getWebhook', '3'], ['setWebhook', '3'],
    ['updateSettings', '3', {conversation_settings: {routing_areas: ['Bazar'],
      routing_agents: [
        {area: 'Bazar', agent_name: 'Ana Pérez', agent_id: 'agent-ana'}]}}],
    ['instance', '3']]);
  // Limited key cannot pick Barão even by hand-typing IDs.
  r = await h.call('put /api/knjpro/config', ownerB,
    {confirm: true, knj_company_id: '5', bot_id: '4', instance_id: '4', enabled: true});
  assert.equal(r.statusCode, 409);
  assert.equal(h.settings.get('crm-b').bot_id, '3');
});

test('scope detection: explicit global marker, inference, unverified manual', () => {
  assert.equal(detectKnjproKeyScope(
    {companies: [{id: '2'}], bots: [], instances: []},
    {data: {global: true}}).key_scope, 'global');
  assert.equal(detectKnjproKeyScope(
    {companies: [{id: '2'}], bots: [{company_id: '2'}], instances: []}).key_scope,
    'company');
  assert.equal(detectKnjproKeyScope({companies: [], bots: [], instances: []}).key_scope,
    'unknown');
  // No lists (limited key without read scopes): manual IDs stay unverified-ok.
  const manual = validateKnjproSelection(
    {companies: [], bots: [], instances: []},
    {knj_company_id: '2', bot_id: '3', instance_id: '3'});
  assert.equal(manual.ok, true);
  assert.equal(manual.verified, false);
});

test('webhook tenant resolution fails closed on duplicate instance claim', async () => {
  const row = company_id => ({company_id, knj_company_id: '5', bot_id: '4',
    instance_id: '4', api_token_encrypted: null, enabled: true,
    webhook_url: null, webhook_secret_encrypted: null, commercial_phone: null});
  const dup = await configByInstance('4',
    async () => ({rowCount: 2, rows: [row('crm-a'), row('crm-b')]}));
  assert.equal(dup, null);
});
