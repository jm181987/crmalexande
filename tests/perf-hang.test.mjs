import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createAuthCache} from '../server/auth-cache.js';
import {chatMessageRows, conversationListRows} from '../server/conversation-queries.js';

// tenantQuery lives in db.js (imports pg + pool); assert its pipelined
// submission shape from source so importing it needs no database.
test('tenant query submits BEGIN+ctx+SQL+COMMIT before awaiting (1 round trip)', () => {
  const src = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function tenantQuery'));
  const submits = [...body.matchAll(/client\.query\(/g)].length;
  assert.ok(submits >= 4);
  assert.ok(body.indexOf("client.query('COMMIT')") < body.indexOf('await begin'),
    'all statements submitted before first await');
  assert.match(src, /pipeline:true/);
  assert.match(src, /statement_timeout:10000/);
  assert.match(src, /query_timeout:12000/);
});

test('auth read cache: hit within TTL, miss after, isolated by key', () => {
  let now = 1000;
  const cache = createAuthCache({ttlMs: 15000, now: () => now});
  cache.set('tokA:/api/conversations', {id: 'u1', company_id: 'c1', role: 'agent'});
  assert.equal(cache.get('tokA:/api/conversations').id, 'u1');
  assert.equal(cache.get('tokB:/api/conversations'), null);
  assert.equal(cache.get('tokA:/api/dashboard'), null);
  now += 15001;
  assert.equal(cache.get('tokA:/api/conversations'), null);
});

test('chat rows: sibling ids first, messages by conversation index, no regexp over messages', async () => {
  const calls = [];
  const queryFn = async (sql, args) => {
    calls.push({sql, args});
    if (sql.includes('SELECT v.contact_id')) return {rowCount: 1, rows: [{contact_id: 'ct1', phone: '59894920949', lid: null}]};
    if (sql.includes('SELECT v.id FROM conversations')) return {rowCount: 2, rows: [{id: 'conv1'}, {id: 'conv2'}]};
    if (sql.includes('FROM messages m')) return {rowCount: 1, rows: [{id: 'm1', created_at: '2026-12-19T12:00:00Z', direction: 'inbound', body: 'hola'}]};
    throw new Error('unexpected ' + sql);
  };
  const user = {id: 'agent1', company_id: 'company1', role: 'agent'};
  const out = await chatMessageRows(user, 'conv1', null, queryFn);
  assert.equal(out.rows.length, 1);
  const msgCall = calls.at(-1);
  assert.match(msgCall.sql, /m\.conversation_id=ANY\(\$1::uuid\[\]\)/);
  assert.doesNotMatch(msgCall.sql, /regexp_replace/);
  assert.deepEqual(msgCall.args[0], ['conv1', 'conv2']);
  // Agent visibility preserved in sibling resolution.
  assert.match(calls[1].sql, /v\.assignee_id=\$6/);
});

test('conversation list truncates last_message payload', async () => {
  let seenSql = '';
  const queryFn = async sql => { seenSql = sql; return {rows: []}; };
  await conversationListRows({id: 'o1', company_id: 'c-perf-test', role: 'owner'}, queryFn);
  assert.match(seenSql, /left\(body,240\)/);
});

test('frontend fetch has a timeout so a hung request cannot kill polling', () => {
  const src = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  assert.match(src, /signal:fetchSignal\(method==='GET'\?20000:45000\)/);
  assert.match(src, /AbortSignal\.timeout\(ms\)/);
});

test('perf indexes script covers polling hot paths and is idempotent', () => {
  const sql = readFileSync(new URL('../scripts/perf-indexes.sql', import.meta.url), 'utf8');
  for (const idx of ['idx_messages_created_at', 'idx_conversations_company_updated',
    'idx_messages_conversation_created_id']) assert.ok(sql.includes(idx), idx);
  assert.doesNotMatch(sql, /CREATE INDEX (?!IF NOT EXISTS)/);
});
