import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveConversationAvatar, fetchKnjProfilePhoto,
  avatarCacheEntry, avatarCacheFresh, AVATAR_TTL_MS
} from '../server/conversation-avatar.js';
import {createKnjproClient} from '../server/knjpro.js';

const CONV = '11111111-1111-4111-8111-111111111111';
const owner = {id: 'u1', company_id: 'co1', role: 'owner'};
const agent = {id: 'a1', company_id: 'co1', role: 'agent'};
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const now = Date.parse('2026-12-19T18:00:00Z');

function fakeQuery(row) {
  const calls = [];
  const queryFn = async (sql, args) => {
    calls.push([sql, args]);
    if (sql.startsWith('SELECT')) {
      // Agent visibility: only own assigned chats resolve.
      if (sql.includes('v.assignee_id=$3') && row?.assignee_id !== args[2]) {
        return {rows: [], rowCount: 0};
      }
      return row ? {rows: [row], rowCount: 1} : {rows: [], rowCount: 0};
    }
    return {rows: [], rowCount: 1};
  };
  return {queryFn, calls};
}
const baseRow = extra => ({
  channel: 'whatsapp', contact_id: 'c1', phone: '59894920949', lid: null,
  custom_fields: {}, assignee_id: 'a1', ...extra
});

test('fresh DB cache serves without any upstream fetch (poll-safe)', async () => {
  const row = baseRow({custom_fields: {whatsapp_avatar: {
    mime: 'image/jpeg', data: jpeg.toString('base64'),
    fetched_at: new Date(now - 60_000).toISOString()}}});
  const {queryFn, calls} = fakeQuery(row);
  const result = await resolveConversationAvatar({
    user: owner, conversationId: CONV, queryFn, now,
    fetchPhoto: async () => assert.fail('must not fetch upstream')});
  assert.equal(result.status, 200);
  assert.deepEqual(result.content, jpeg);
  assert.equal(calls.length, 1); // one SELECT, no UPDATE, no KNJ call
});

test('stale cache fetches once, stores on the contact, then serves', async () => {
  const row = baseRow({custom_fields: {whatsapp_avatar: {
    mime: 'image/jpeg', data: jpeg.toString('base64'),
    fetched_at: new Date(now - AVATAR_TTL_MS - 1000).toISOString()}}});
  const {queryFn, calls} = fakeQuery(row);
  let fetches = 0;
  const result = await resolveConversationAvatar({
    user: owner, conversationId: CONV, queryFn, now,
    fetchPhoto: async (companyId, contact) => {
      fetches++;
      assert.equal(companyId, 'co1');
      assert.equal(contact.phone, '59894920949');
      return {content: jpeg, mime: 'image/jpeg'};
    }});
  assert.equal(result.status, 200);
  assert.equal(fetches, 1);
  const update = calls.find(([sql]) => sql.startsWith('UPDATE contacts'));
  assert.ok(update, 'cache stored on contact');
  assert.deepEqual(update[1].slice(0, 2), ['c1', 'co1']); // company-scoped
  assert.match(update[1][2], /whatsapp_avatar|image\/jpeg/);
});

test('no photo is negative-cached; fresh negative never refetches', async () => {
  const row = baseRow();
  const {queryFn, calls} = fakeQuery(row);
  const result = await resolveConversationAvatar({
    user: owner, conversationId: CONV, queryFn, now,
    fetchPhoto: async () => ({none: true})});
  assert.equal(result.status, 404);
  const stored = JSON.parse(calls.find(([sql]) => sql.startsWith('UPDATE'))[1][2]);
  assert.equal(stored.none, true);
  const entry = avatarCacheEntry({whatsapp_avatar: stored});
  assert.equal(avatarCacheFresh(entry, now + 60_000), true);
  assert.equal(avatarCacheFresh(entry, now + 25 * 60 * 60 * 1000), false);
});

test('visibility: agent only own chats, other company never resolves', async () => {
  const row = baseRow({assignee_id: 'someone-else'});
  const {queryFn} = fakeQuery(row);
  const denied = await resolveConversationAvatar({
    user: agent, conversationId: CONV, queryFn, now,
    fetchPhoto: async () => assert.fail('must not fetch')});
  assert.equal(denied.status, 404);
  const own = await resolveConversationAvatar({
    user: agent, conversationId: CONV, now,
    queryFn: fakeQuery(baseRow()).queryFn,
    fetchPhoto: async () => ({content: jpeg, mime: 'image/jpeg'})});
  assert.equal(own.status, 200);
  const bad = await resolveConversationAvatar({
    user: owner, conversationId: '../etc', queryFn, now,
    fetchPhoto: async () => assert.fail('must not fetch')});
  assert.equal(bad.status, 404);
});

test('non-WhatsApp channel and unavailable provider fall back to initials', async () => {
  const internal = await resolveConversationAvatar({
    user: owner, conversationId: CONV, now,
    queryFn: fakeQuery(baseRow({channel: 'internal'})).queryFn,
    fetchPhoto: async () => assert.fail('must not fetch')});
  assert.equal(internal.status, 404);
  const evolution = await fetchKnjProfilePhoto('co1',
    {phone: '59894920949'}, {provider: 'evolution'});
  assert.deepEqual(evolution, {unavailable: true});
});

test('KNJ fetch: phone first, LID fallback, 404 means none', async () => {
  const seen = [];
  const client = {profilePhoto: async (instance, contact) => {
    seen.push([instance, contact]);
    if (contact === '123456@lid') return {content: jpeg, mime: 'image/jpeg'};
    throw Object.assign(new Error('KNJ request failed: HTTP 404'), {status: 404});
  }};
  const cfg = {enabled: true, instance_id: '3', token: 'a'.repeat(64)};
  process.env.KNJPRO_ENABLED = 'true';
  try {
    const photo = await fetchKnjProfilePhoto('co1',
      {phone: '59894920949', lid: '123456@lid'},
      {provider: 'knjpro', config: cfg, client});
    assert.deepEqual(photo.content, jpeg);
    assert.deepEqual(seen, [['3', '59894920949'], ['3', '123456@lid']]);
    const none = await fetchKnjProfilePhoto('co1',
      {phone: '59811111111'}, {provider: 'knjpro', config: cfg, client});
    assert.deepEqual(none, {none: true});
  } finally { delete process.env.KNJPRO_ENABLED; }
});

test('KNJ client profilePhoto hits documented endpoint with binary accept', async () => {
  const client = createKnjproClient({token: 'a'.repeat(64), fetchImpl: async (url, options) => {
    assert.equal(url,
      'https://bots.knjpro.site/api/v1/admin/instances/3/conversations/123456%40lid/profile-photo');
    assert.match(options.headers.Accept, /image\/jpeg/);
    return new Response(jpeg, {headers: {'content-type': 'image/jpeg'}});
  }});
  const photo = await client.profilePhoto('3', '123456@lid');
  assert.equal(photo.mime, 'image/jpeg');
  assert.deepEqual(photo.content, jpeg);
});
