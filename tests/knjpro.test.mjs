import test from 'node:test';
import assert from 'node:assert/strict';
import {createKnjproClient} from '../server/knjpro.js';

const token='a'.repeat(64);
test('status uses documented endpoint and bearer auth',async()=>{
 const client=createKnjproClient({token,fetchImpl:async(url,options)=>{
  assert.equal(url,'https://bots.knjpro.site/api/v1/admin/instances/123');
  assert.equal(options.headers.Authorization,'Bearer '+token);
  assert.equal(options.redirect,'error');
  return new Response(JSON.stringify({data:{status:'connected'}}));
 }});
 assert.equal((await client.instance('123')).data.status,'connected');
});
test('invalid IDs and unconfirmed actions never call upstream',()=>{
 const client=createKnjproClient({token,fetchImpl:()=>assert.fail('Unexpected network request')});
 assert.throws(()=>client.instance('../companies'));
 assert.throws(()=>client.action('123','relink'));
});
test('upstream errors do not expose response body',async()=>{
 const client=createKnjproClient({token,fetchImpl:async()=>new Response('private details',{status:403})});
 await assert.rejects(client.permissions(),{message:'KNJ request failed: HTTP 403'});
});
test('QR PNG uses binary response',async()=>{
 const client=createKnjproClient({token,fetchImpl:async(url,options)=>{
  assert.match(url,/\/instances\/123\/qr\?format=png$/);
  assert.equal(options.headers.Accept,'image/png');
  return new Response(new Uint8Array([137,80,78,71]),{headers:{'content-type':'image/png'}});
 }});
 assert.deepEqual(new Uint8Array(await client.qr('123','png')),new Uint8Array([137,80,78,71]));
});
import {validateSettingsPatch,validateConfig} from '../server/knjpro.js';
test('settings patch whitelist drops unknown fields',()=>{
 assert.deepEqual(validateSettingsPatch({ai_enabled:true,evil:1,conversation_settings:{memoryEnabled:true,hack:true,followupHours:24}}),
  {ai_enabled:true,conversation_settings:{memoryEnabled:true,followupHours:24}});
 assert.throws(()=>validateSettingsPatch({ai_enabled:'yes'}));
 assert.deepEqual(validateSettingsPatch({conversation_settings:{routing_agents:[{area:' Bazar ',agent_name:' Ana Pérez ',agent_id:'a1'},{area:'bazar',agent_name:'Otra'}]}}),
  {conversation_settings:{routing_agents:[{area:'Bazar',agent_name:'Ana Pérez',agent_id:'a1'}]}});
 assert.throws(()=>validateSettingsPatch({conversation_settings:{routing_agents:[{area:'Cosméticos'}]}}));
 assert.throws(()=>validateSettingsPatch({conversation_settings:{routing_agents:'Bazar'}}));
 assert.deepEqual(validateSettingsPatch({conversation_settings:{routing_areas:[' Bazar ','Electrónicos','bazar']}}),
  {conversation_settings:{routing_areas:['Bazar','Electrónicos']}});
 assert.throws(()=>validateSettingsPatch({conversation_settings:{routing_areas:['Bazar',42]}}));
 assert.throws(()=>validateSettingsPatch({conversation_settings:{routing_areas:'Bazar'}}));
 assert.throws(()=>validateSettingsPatch({}));
});
test('config requires confirmation and valid ids/token',()=>{
 assert.throws(()=>validateConfig({enabled:true}));
 assert.throws(()=>validateConfig({confirm:true,instance_id:'x'}));
 assert.throws(()=>validateConfig({confirm:true,api_token:'short'}));
 assert.equal(validateConfig({confirm:true,instance_id:'123',enabled:true}).instance_id,'123');
});

import {createHmac} from 'node:crypto';
import {validateMessage, validateWebhookConfig, verifyKnjproSignature, normalizeKnjproWebhook} from '../server/knjpro.js';

test('sendMessage posts documented payload and returns sent status', async () => {
 const client = createKnjproClient({token, fetchImpl: async (url, options) => {
  assert.equal(url, 'https://bots.knjpro.site/api/v1/admin/instances/123/messages');
  assert.equal(options.method, 'POST');
  assert.deepEqual(JSON.parse(options.body), {to: '59894920949', type: 'text', text: 'Hola'});
  return new Response(JSON.stringify({data: {id: 55, instance_id: 123, to: '59894920949', type: 'text', status: 'sent', created_at: '2026-12-18T00:00:00Z'}}), {status: 201});
 }});
 const sent = await client.sendMessage('123', {to: '+59894920949', type: 'text', text: ' Hola '});
 assert.equal(sent.data.status, 'sent');
 assert.equal(sent.data.id, 55);
});
test('sendMessage validates media and rejects invalid input without network', async () => {
 const client = createKnjproClient({token, fetchImpl: async (url, options) => {
  assert.deepEqual(JSON.parse(options.body), {to: '59894920949', type: 'document', media_url: 'https://example.com/a.pdf', filename: 'a.pdf', mimetype: 'application/pdf'});
  return new Response(JSON.stringify({data: {id: 56, status: 'sent'}}), {status: 201});
 }});
 await client.sendMessage('123', {to: '59894920949', type: 'document', media_url: 'https://example.com/a.pdf', filename: 'a.pdf', mimetype: 'application/pdf'});
 assert.throws(() => validateMessage({to: '123', type: 'text', text: 'x'}));
 assert.throws(() => validateMessage({to: '59894920949', type: 'text', text: '  '}));
 assert.throws(() => validateMessage({to: '59894920949', type: 'image', media_url: 'http://example.com/a.png'}));
 assert.equal(validateMessage({to: '59894920949', type: 'video', media_url: 'https://example.com/a.mp4'}).type, 'video');
 assert.equal(validateMessage({to: '59894920949', type: 'sticker', media_url: 'https://example.com/a.webp'}).type, 'sticker');
 assert.throws(() => validateMessage({to: '59894920949', type: 'poll', text: 'x'}));
});
test('message and conversation reads use documented endpoints', async () => {
 const urls = [];
 const client = createKnjproClient({token, fetchImpl: async url => {
  urls.push(url);
  return new Response(JSON.stringify({data: []}));
 }});
 await client.getMessage('123', '55');
 await client.listConversations('123', {limit: 10});
 await client.listConversationMessages('123', '+59894920949', {limit: 10});
 assert.deepEqual(urls, [
  'https://bots.knjpro.site/api/v1/admin/instances/123/messages/55',
  'https://bots.knjpro.site/api/v1/admin/instances/123/conversations?limit=10',
  'https://bots.knjpro.site/api/v1/admin/instances/123/conversations/59894920949/messages?limit=10'
 ]);
 assert.throws(() => client.getMessage('123', '../55'));
});
test('webhook config get/set/delete', async () => {
 const calls = [];
 const client = createKnjproClient({token, fetchImpl: async (url, options) => {
  calls.push([options.method, url, options.body ? JSON.parse(options.body) : null]);
  if (options.method === 'DELETE') return new Response(null, {status: 204});
  return new Response(JSON.stringify({data: {url: 'https://crm.example.com/api/webhooks/knjpro', events: ['message.received', 'message.status'], enabled: true}}));
 }});
 await client.getWebhook('123');
 await client.setWebhook('123', {url: 'https://crm.example.com/api/webhooks/knjpro', secret: 's'.repeat(32)});
 const deleted = await client.deleteWebhook('123');
 assert.equal(deleted.data, null);
 assert.equal(calls[1][0], 'PUT');
 assert.deepEqual(calls[1][2].events, ['message.received', 'message.sent', 'message.status', 'message.reaction', 'message.edited', 'message.deleted', 'appointment.created', 'appointment.updated', 'appointment.cancelled']);
 assert.equal(calls[2][0], 'DELETE');
 assert.throws(() => validateWebhookConfig({url: 'http://crm.example.com/hook', secret: 's'.repeat(32)}));
 assert.throws(() => validateWebhookConfig({url: 'https://crm.example.com/hook', secret: 'short'}));
 assert.throws(() => validateWebhookConfig({url: 'https://crm.example.com/hook', secret: 's'.repeat(32), events: ['other']}));
});
test('webhook signature verifies HMAC over raw body only', () => {
 const secret = 'webhook-secret-0123456789';
 const raw = Buffer.from(JSON.stringify({event: 'message.received', instance_id: 123}));
 const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
 assert.equal(verifyKnjproSignature(secret, raw, signature), true);
 assert.equal(verifyKnjproSignature(secret, Buffer.from(raw.toString() + ' '), signature), false);
 assert.equal(verifyKnjproSignature('other-secret-0123456789', raw, signature), false);
 assert.equal(verifyKnjproSignature(secret, raw, 'sha256=xyz'), false);
 assert.equal(verifyKnjproSignature(secret, raw, undefined), false);
 assert.equal(verifyKnjproSignature('', raw, signature), false);
});
test('webhook payload normalization and idempotency key inputs', () => {
 const payload = {event: 'message.received', instance_id: 123, company_id: 7,
  message: {id: 900, contact: '59894920949', direction: 'inbound', body: 'Hola', type: 'text', status: 'received', created_at: '2026-12-18T00:00:00Z'}};
 const event = normalizeKnjproWebhook(payload);
 assert.equal(event.phone, '59894920949');
 assert.equal(event.direction, 'inbound');
 assert.equal(event.message_id, '900');
 // Same message.id always maps to the same external_id, so a redelivery is a
 // no-op against the unique external_id index.
 assert.equal('knjpro:' + event.instance_id + ':' + event.message_id, 'knjpro:123:900');
 const status = normalizeKnjproWebhook({event: 'message.status', instance_id: 123,
  message: {id: 55, contact: '59894920949', direction: 'outbound', body: 'Hola', type: 'text', status: 'delivered'}});
 assert.equal(status.status, 'delivered');
 assert.equal(normalizeKnjproWebhook({event: 'other', instance_id: 123, message: {id: 1}}), null);
 assert.equal(normalizeKnjproWebhook({event: 'message.received', instance_id: 'x', message: {id: 1, contact: '59894920949'}}), null);
 assert.equal(normalizeKnjproWebhook({event: 'message.received', instance_id: 123, message: {contact: '59894920949'}}), null);
});
test('config accepts webhook fields with validation', () => {
 const v = validateConfig({confirm: true, instance_id: '123', enabled: true,
  webhook_url: 'https://crm.example.com/api/webhooks/knjpro', webhook_secret: 's'.repeat(32)});
 assert.equal(v.webhook_url, 'https://crm.example.com/api/webhooks/knjpro');
 assert.throws(() => validateConfig({confirm: true, webhook_url: 'http://crm.example.com/hook'}));
 assert.throws(() => validateConfig({confirm: true, webhook_secret: 'short'}));
});
test('config route stays reachable for owner when KNJPRO_ENABLED is off', async () => {
 process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@127.0.0.1:1/db';
 delete process.env.KNJPRO_ENABLED;
 const {registerKnjproAdmin} = await import('../server/knjpro-admin.js');
 const routes = {};
 const app = {};
 for (const m of ['get','put','post','patch','delete'])
  app[m] = (path, ...handlers) => { routes[m + ' ' + path] = handlers; };
 const auth = (req, res, next) => next();
 registerKnjproAdmin(app, auth);
 async function call(key, user) {
  const req = {user, body: {}};
  const res = {statusCode: 200, body: null,
   set() { return this; },
   status(c) { this.statusCode = c; return this; },
   json(b) { this.body = b; return this; },
   type() { return this; }, send(b) { this.body = b; return this; }};
  const handlers = routes[key];
  await new Promise((resolve, reject) => {
   let i = 0;
   const next = () => { const h = handlers[i++]; if (!h) return resolve();
    Promise.resolve(h(req, res, next)).then(() => { if (res.body !== null) resolve(); }, reject); };
   next(); setTimeout(resolve, 8000);
  });
  return res;
 }
 const owner = {role: 'owner', company_id: '00000000-0000-0000-0000-000000000001'};
 const cfg = await call('get /api/knjpro/config', owner);
 assert.equal(cfg.statusCode, 200);
 assert.equal(cfg.body.server_enabled, false);
 assert.ok('db_status' in cfg.body);
 const status = await call('get /api/knjpro/status', owner);
 assert.equal(status.statusCode, 404);
 assert.equal(status.body.code, 'knjpro_disabled');
 const forbidden = await call('get /api/knjpro/config', {role: 'agent', company_id: owner.company_id});
 assert.equal(forbidden.statusCode, 403);
});

import {filterKnjproInstances} from '../server/knjpro.js';
test('instance discovery filters by company/bot and maps status', () => {
 const rows = [
  {id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected', enabled: true},
  {id: '1', company_id: '1', name: 'Kellybot', runtime_status: 'connected'},
  {id: '4', company_id: '2', name: 'Otro', runtime_status: 'starting'},
  {id: 'x', company_id: '2'}];
 assert.deepEqual(filterKnjproInstances(rows, {companyId: '2', botId: '3'}),
  [{id: '3', bot_id: '3', company_id: '2', name: 'Mathias', status: 'connected', connected: true, enabled: true}]);
 assert.equal(filterKnjproInstances(rows, {companyId: '2'}).length, 2);
 assert.equal(filterKnjproInstances(rows).length, 3);
 assert.deepEqual(filterKnjproInstances(null, {companyId: '2'}), []);
 assert.throws(() => filterKnjproInstances(rows, {companyId: 'x'}));
});
test('instances client lists with company filter', async () => {
 const client = createKnjproClient({token, fetchImpl: async url => {
  assert.equal(url, 'https://bots.knjpro.site/api/v1/admin/instances?limit=100&company_id=2');
  return new Response(JSON.stringify({data: [{id: '3', company_id: '2', runtime_status: 'connected'}], pagination: {next_after: null}}));
 }});
 assert.equal((await client.instances({companyId: '2', limit: 100})).data[0].id, '3');
});

import {fetchKnjproOptions, normalizeKnjproCompanies, normalizeKnjproBots} from '../server/knjpro.js';
test('config options normalize companies/bots with name, id and status', async () => {
  assert.deepEqual(normalizeKnjproCompanies([{id: 2, name: 'Zarko CRM', status: 'active', plan: 'starter'}, {id: 'x'}]),
    [{id: '2', name: 'Zarko CRM', status: 'active', plan: 'starter'}]);
  assert.deepEqual(normalizeKnjproBots([{id: 3, company_id: 2, name: 'Mathias', runtime_status: 'connected', enabled: true}]),
    [{id: '3', company_id: '2', name: 'Mathias', status: 'connected', enabled: true}]);
  const client = {
    companies: async () => ({data: [{id: '2', name: 'Zarko CRM', status: 'active'}], pagination: {next_after: null}}),
    bots: async () => ({data: [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'}]}),
    instances: async () => ({data: [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'}]})
  };
  const options = await fetchKnjproOptions(client);
  assert.equal(options.companies[0].name, 'Zarko CRM');
  assert.equal(options.bots[0].company_id, '2');
  assert.equal(options.instances[0].connected, true);
  assert.deepEqual(options.errors, {});
});
test('config options degrade per scope: no companies/instances read still offers bots', async () => {
  const forbidden = () => Promise.reject(Object.assign(new Error('HTTP 403'), {status: 403}));
  const client = {
    companies: forbidden,
    bots: async () => ({data: [{id: '3', company_id: '2', name: 'Mathias', runtime_status: 'connected'}]}),
    instances: forbidden
  };
  const options = await fetchKnjproOptions(client);
  assert.deepEqual(options.companies, [{id: '2', name: null, status: null, plan: null}]);
  assert.equal(options.instances[0].id, '3'); // instance = local bot
  assert.equal(options.instances_from_bots, true);
  assert.match(options.errors.companies, /forbidden_scope/);
  assert.match(options.errors.instances, /forbidden_scope/);
});
test('config options paginate and isolate tenants by company_id', async () => {
  const pages = {
    companies: [{data: [{id: '2', name: 'Zarko'}], pagination: {next_after: '2'}},
                {data: [{id: '3', name: 'Otra'}], pagination: {next_after: null}}],
    bots: [{data: [{id: '3', company_id: '2', name: 'Mathias'}], pagination: {next_after: null}}],
    instances: [{data: [], pagination: {next_after: null}}]
  };
  const client = Object.fromEntries(Object.entries(pages).map(([k, list]) => {
    let i = 0; return [k, async () => list[i++]];
  }));
  const options = await fetchKnjproOptions(client);
  assert.deepEqual(options.companies.map(c => c.id), ['2', '3']);
  assert.equal(options.bots[0].company_id, '2');
});
