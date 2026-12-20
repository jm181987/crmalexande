import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {normalizeKnjproWebhook, createKnjproClient} from '../server/knjpro.js';
import {pendingKnjMedia, mediaRange, resolveKnjMessageMedia,
  fetchKnjAttachment} from '../server/knj-media.js';
import {actionForRequest, moduleKeyForPath} from '../server/user-permissions.js';

const src = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const TO = '59894920949';
const CONV = '11111111-1111-4111-8111-111111111111';
const MSG = '22222222-2222-4222-8222-222222222222';
const MEDIA = '33333333-3333-4333-8333-333333333333';

const webhook = message => normalizeKnjproWebhook({
  event: 'message.received', instance_id: '3',
  message: {id: 'M1', phone: TO, direction: 'in', origin: 'contact', ...message}});

// Real KNJ contract: media:{kind,mimetype,filename}, no URL anywhere.
test('received audio/video/image without URL keep a pending player marker', () => {
  const audio = webhook({type: 'audio', ptt: true, body: '[Audio]',
    media: {kind: 'audio', mimetype: 'audio/ogg; codecs=opus', filename: null}});
  assert.equal(audio.body, '[CRM_MEDIA:ptt:knj-pending:Archivo multimedia]');
  const image = webhook({type: 'image', body: 'Mirá',
    media: {kind: 'image', mimetype: 'image/jpeg', filename: 'foto.jpg'}});
  assert.equal(image.body, 'Mirá\n[CRM_MEDIA:image:knj-pending:foto.jpg]');
  const video = webhook({type: 'video', body: '[Video]',
    media: {kind: 'video', mimetype: 'video/mp4', filename: 'clip.mp4'}});
  assert.equal(video.body, '[CRM_MEDIA:video:knj-pending:clip.mp4]');
});

test('outbound bot voice gets no pending marker (not archived inbound)', () => {
  const bot = normalizeKnjproWebhook({event: 'message.sent', instance_id: '3',
    message: {id: 'M2', phone: TO, direction: 'out', origin: 'bot',
      type: 'audio', body: 'Respuesta', media: {kind: 'audio', mimetype: 'audio/ogg'}}});
  assert.ok(!bot.body.includes('knj-pending'));
});

test('pendingKnjMedia reads marker and legacy labels', () => {
  assert.deepEqual(pendingKnjMedia('x\n[CRM_MEDIA:video:knj-pending:clip.mp4]'),
    {kind: 'video', filename: 'clip.mp4',
     marker: '[CRM_MEDIA:video:knj-pending:clip.mp4]'});
  assert.equal(pendingKnjMedia('[Audio]').kind, 'ptt');
  assert.equal(pendingKnjMedia('[Imagen]').kind, 'image');
  assert.equal(pendingKnjMedia('hola'), null);
  assert.equal(pendingKnjMedia('[CRM_MEDIA:image:/api/conversations/x/media/y:f.jpg]'), null);
});

test('mediaRange handles seek, suffix and unsatisfiable', () => {
  assert.deepEqual(mediaRange('bytes=10-19', 100), {start: 10, end: 19});
  assert.deepEqual(mediaRange('bytes=90-', 100), {start: 90, end: 99});
  assert.deepEqual(mediaRange('bytes=-10', 100), {start: 90, end: 99});
  assert.equal(mediaRange('bytes=100-', 100), false);
  assert.equal(mediaRange(null, 100), null);
  assert.equal(mediaRange('bytes=0-999', 100).end, 99);
});

const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64, 7)]);
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'),
  Buffer.alloc(64, 3)]);
const jpg = Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(64, 5)]);

function fakeDb(row) {
  const calls = [];
  const queryFn = async (sql, args) => {
    calls.push({sql, args});
    if (sql.startsWith('SELECT m.id')) return {rows: row ? [row] : []};
    if (sql.startsWith('INSERT INTO crm_chat_media')) return {rows: [{id: MEDIA}]};
    return {rows: []};
  };
  return {queryFn, calls};
}
const rowFor = body => ({id: MSG, body, external_id: 'knjpro:3:ABC123',
  conversation_id: CONV, phone: TO, lid: null});

for (const [kind, body, file] of [
  ['ptt', '[CRM_MEDIA:ptt:knj-pending:nota.ogg]',
    {content: ogg, mime: 'audio/ogg', filename: 'nota.ogg'}],
  ['video', '[CRM_MEDIA:video:knj-pending:clip.mp4]',
    {content: mp4, mime: 'video/mp4', filename: 'clip.mp4'}],
  ['image', '[Imagen]', {content: jpg, mime: 'image/jpeg', filename: 'foto.jpg'}]
]) {
  test('first play downloads, stores and rewrites marker: ' + kind, async () => {
    const {queryFn, calls} = fakeDb(rowFor(body));
    let fetched = null;
    const result = await resolveKnjMessageMedia({
      user: {company_id: 'company-1', role: 'owner', id: 'u1'},
      conversationId: CONV, messageId: MSG, queryFn,
      fetchAttachment: async (companyId, target) => {
        fetched = {companyId, target};
        return file;
      }});
    assert.equal(result.status, 200);
    assert.equal(result.mime, file.mime);
    assert.deepEqual(fetched.target,
      {instanceId: '3', phone: TO, lid: null, messageId: 'ABC123'});
    const insert = calls.find(c => c.sql.startsWith('INSERT INTO crm_chat_media'));
    assert.deepEqual(insert.args.slice(0, 4),
      ['company-1', CONV, file.mime, file.filename]);
    const update = calls.find(c => c.sql.startsWith('UPDATE messages'));
    assert.ok(update.args[1].includes(
      '[CRM_MEDIA:' + kind + ':/api/conversations/' + CONV + '/media/' + MEDIA + ':'));
    assert.ok(!update.args[1].includes('knj-pending'));
  });
}

test('agent visibility is scoped to assigned conversations', async () => {
  const {queryFn, calls} = fakeDb(null);
  const result = await resolveKnjMessageMedia({
    user: {company_id: 'company-1', role: 'agent', id: 'agent-9'},
    conversationId: CONV, messageId: MSG, queryFn,
    fetchAttachment: async () => { throw new Error('must not fetch'); }});
  assert.equal(result.status, 404);
  assert.match(calls[0].sql, /c\.company_id=\$3 AND c\.assignee_id=\$4/);
  assert.deepEqual(calls[0].args, [MSG, CONV, 'company-1', 'agent-9']);
});

test('non-pending or non-KNJ messages never fetch', async () => {
  for (const row of [rowFor('hola'),
    {...rowFor('[Audio]'), external_id: 'evolution:1'}]) {
    const {queryFn} = fakeDb(row);
    const result = await resolveKnjMessageMedia({
      user: {company_id: 'company-1', role: 'owner', id: 'u1'},
      conversationId: CONV, messageId: MSG, queryFn,
      fetchAttachment: async () => { throw new Error('must not fetch'); }});
    assert.equal(result.status, 404);
  }
});

test('bad mime/signature from upstream is not stored or served', async () => {
  const {queryFn, calls} = fakeDb(rowFor('[Audio]'));
  const result = await resolveKnjMessageMedia({
    user: {company_id: 'company-1', role: 'owner', id: 'u1'},
    conversationId: CONV, messageId: MSG, queryFn,
    fetchAttachment: async () => ({content: Buffer.from('<html>x</html>'),
      mime: 'text/html', filename: 'x.html'})});
  assert.equal(result.status, 404);
  assert.ok(!calls.some(c => c.sql.startsWith('INSERT')));
});

test('fetchKnjAttachment only uses the saved instance of the company', async () => {
  const cfg = {enabled: true, instance_id: '3', token: 'a'.repeat(64)};
  process.env.KNJPRO_ENABLED = 'true';
  try {
    let asked = null;
    const file = await fetchKnjAttachment('company-1',
      {instanceId: '3', phone: TO, messageId: 'ABC123'},
      {provider: 'knjpro', config: cfg,
       client: {attachment: async (...args) => { asked = args;
         return {content: ogg, mime: 'audio/ogg', filename: 'a.ogg'}; }}});
    assert.equal(file.mime, 'audio/ogg');
    assert.deepEqual(asked, ['3', TO, 'ABC123']);
    const wrong = await fetchKnjAttachment('company-1',
      {instanceId: '99', phone: TO, messageId: 'ABC123'},
      {provider: 'knjpro', config: cfg,
       client: {attachment: async () => { throw new Error('must not fetch'); }}});
    assert.equal(wrong, null);
  } finally { delete process.env.KNJPRO_ENABLED; }
});

test('client attachment hits the KNJ endpoint with bearer token', async () => {
  let seen = null;
  const client = createKnjproClient({token: 'b'.repeat(64),
    fetchImpl: async (url, options) => {
      seen = {url, options};
      return new Response(ogg, {status: 200, headers: {
        'content-type': 'audio/ogg',
        'content-disposition': "inline; filename=nota.ogg; filename*=UTF-8''nota.ogg"}});
    }});
  const file = await client.attachment('3', TO, 'ABC123');
  assert.equal(seen.url, 'https://bots.knjpro.site/api/v1/admin/instances/3' +
    '/conversations/' + TO + '/messages/ABC123/attachment');
  assert.match(seen.options.headers.Authorization, /^Bearer b{64}$/);
  assert.equal(file.mime, 'audio/ogg');
  assert.equal(file.filename, 'nota.ogg');
});

test('route permission is conversations view; UI renders pending players', () => {
  assert.equal(moduleKeyForPath('/api/conversations/x/messages/y/knj-media'),
    'conversations');
  assert.equal(actionForRequest('GET', '/api/conversations/x/messages/y/knj-media'),
    'view');
  const ui = src('src/main.jsx');
  assert.match(ui, /knj-pending/);
  assert.match(ui, /\/knj-media/);
  assert.match(ui, /preload=\{pending\?"none":"metadata"\}/);
  assert.match(src('server/index.js'), /registerKnjMedia\(app/);
});
