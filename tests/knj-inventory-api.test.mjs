import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

// db.js creates a pg Pool at import; the handlers under test receive a
// fake query, so no database is touched.
process.env.DATABASE_URL ||= 'postgres://fake:fake@localhost:5432/fake';
const {createKnjInventoryHandler, createKnjKeyAdminHandlers, ensureKnjKeySchema, hashKnjKey, registerKnjInventoryApi, resetKnjSchemaForTests} =
  await import('../server/knj-inventory-api.js');

const ENV_KEY = 'clave-de-prueba-larga-123456';
const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const ROWS = [
  {company_id: COMPANY, name: 'Remera básica', sku: 'REM-001', price: '499.00', currency: 'UYU', quantity: '12', status: 'available', image_url: '/api/public/inventory-image/abc'},
  {company_id: COMPANY, name: 'Pantalón jean', sku: 'PAN-002', price: 1299, currency: 'UYU', quantity: 3, status: 'available', image_url: 'https://cdn.example.com/pan.jpg'},
  {company_id: COMPANY, name: 'Vendido', sku: 'VEN-003', price: 10, currency: 'UYU', quantity: 0, status: 'sold', image_url: null},
  {company_id: OTHER, name: 'Remera de otra empresa', sku: 'REM-999', price: 1, currency: 'UYU', quantity: 99, status: 'available', image_url: null},
];

// In-memory fake honoring the SQL contracts of both handlers: key table
// (hash lookup, one active per company, revoke, last-used) and inventory
// (company + status + ILIKE term).
function fakeDb() {
  const keys = [];
  const calls = [];
  const query = async (sql, args = []) => {
    calls.push({sql, args});
    if (/CREATE TABLE|CREATE UNIQUE INDEX/.test(sql)) return {rows: [], rowCount: 0};
    if (/FROM public\.crm_knj_inventory_api_keys WHERE key_hash=\$1/.test(sql)) {
      const row = keys.find(k => k.key_hash === args[0]);
      return {rows: row ? [{id: row.id, company_id: row.company_id, revoked_at: row.revoked_at}] : [],
              rowCount: row ? 1 : 0};
    }
    if (/FROM public\.crm_knj_inventory_api_keys\s+WHERE company_id=\$1 AND revoked_at IS NULL/.test(sql)) {
      const row = keys.find(k => k.company_id === args[0] && !k.revoked_at);
      return {rows: row ? [{key_hash: row.key_hash, created_at: row.created_at, last_used_at: row.last_used_at}] : [],
              rowCount: row ? 1 : 0};
    }
    if (/WITH revoked AS/.test(sql)) {
      for (const k of keys) if (k.company_id === args[0] && !k.revoked_at) k.revoked_at = new Date();
      const row = {id: args[1], company_id: args[0], key_hash: args[2], created_by: args[3],
                   created_at: new Date(), revoked_at: null, last_used_at: null};
      keys.push(row);
      return {rows: [{created_at: row.created_at}], rowCount: 1};
    }
    if (/SET revoked_at=now\(\)\s+WHERE company_id=\$1/.test(sql)) {
      let n = 0;
      for (const k of keys) if (k.company_id === args[0] && !k.revoked_at) { k.revoked_at = new Date(); n++; }
      return {rows: n ? [{id: 'x'}] : [], rowCount: n};
    }
    if (/SET last_used_at=now\(\)/.test(sql)) {
      const row = keys.find(k => k.id === args[0]);
      if (row) row.last_used_at = new Date();
      return {rows: [], rowCount: row ? 1 : 0};
    }
    assert.match(sql, /FROM crm_inventory_items/);
    assert.match(sql, /company_id=\$1/);
    assert.match(sql, /status='available'/);
    const [companyId, term, limit] = args;
    const needle = term.replace(/\\(.)/g, '$1').toLowerCase();
    const rows = ROWS.filter(r => r.company_id === companyId && r.status === 'available'
      && (!needle || r.name.toLowerCase().includes(needle) || (r.sku || '').toLowerCase().includes(needle)))
      .slice(0, limit);
    return {rows, rowCount: rows.length};
  };
  return {keys, calls, query};
}
function mockRes() {
  return {
    statusCode: 200, body: null, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
const ensureOk = async () => true;
const publicHandler = (db, env = {}) => createKnjInventoryHandler({
  query: db.query, env, ensureSchema: ensureOk,
  runWithTenant: async (companyId, run) => { db.calls.push({tenant: companyId}); return run(); },
});
const admin = db => createKnjKeyAdminHandlers({query: db.query, ensureSchema: ensureOk});
const req = (headers = {}, query = {}) => ({headers, query});
const asUser = (role, company_id = COMPANY) => ({user: {id: OWNER, role, company_id}, headers: {}, query: {}});
async function generateKey(db, role = 'owner', company = COMPANY) {
  const res = mockRes();
  await admin(db).generate(asUser(role, company), res);
  assert.equal(res.statusCode, 201);
  return res.body.key;
}

test('ensure crea la tabla sola: hash, empresa, revocada, última usada, una activa', async () => {
  resetKnjSchemaForTests();
  const ddl = [];
  const ok = await ensureKnjKeySchema(async sql => { ddl.push(sql); return {rows: [], rowCount: 0}; });
  assert.equal(ok, true);
  assert.match(ddl[0], /CREATE TABLE IF NOT EXISTS public\.crm_knj_inventory_api_keys/);
  assert.match(ddl[0], /company_id uuid NOT NULL/);
  assert.doesNotMatch(ddl[0], /REFERENCES/);
  assert.match(ddl[0], /key_hash text NOT NULL UNIQUE/);
  assert.match(ddl[0], /revoked_at timestamptz/);
  assert.match(ddl[0], /last_used_at timestamptz/);
  assert.match(ddl.join('\n'), /CREATE UNIQUE INDEX IF NOT EXISTS .* WHERE revoked_at IS NULL/s);
});

test('generar guarda solo el hash, nunca la clave; estado no la filtra', async () => {
  const db = fakeDb();
  const key = await generateKey(db);
  assert.match(key, /^knj_[A-Za-z0-9_-]{40,}$/);
  assert.equal(db.keys.length, 1);
  assert.equal(db.keys[0].key_hash, createHash('sha256').update(key).digest('hex'));
  assert.equal(db.keys[0].key_hash, hashKnjKey(key));
  assert.notEqual(db.keys[0].key_hash, key);
  assert.ok(!JSON.stringify(db.keys).includes(key));
  assert.equal(db.keys[0].company_id, COMPANY);
  const res = mockRes();
  await admin(db).status(asUser('owner'), res);
  assert.equal(res.body.configured, true);
  assert.ok(!JSON.stringify(res.body).includes(key));
  assert.ok(!JSON.stringify(res.body).includes(db.keys[0].key_hash));
});

test('endpoint con clave de base devuelve solo su empresa y sella last_used', async () => {
  const db = fakeDb();
  const key = await generateKey(db);
  await generateKey(db, 'owner', OTHER);
  const res = mockRes();
  await publicHandler(db)(req({'x-api-key': key}), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.map(d => d.sku), ['REM-001', 'PAN-002']);
  assert.deepEqual(res.body.data[0], {
    producto: 'Remera básica', sku: 'REM-001', precio: 499, stock: 12,
    moneda: 'UYU', imagen: 'https://www.grupozarko.com.br/api/public/inventory-image/abc',
  });
  assert.ok(db.calls.some(c => c.tenant === COMPANY));
  assert.ok(db.keys.find(k => k.company_id === COMPANY).last_used_at);
  // q filtra por nombre/SKU y escapa comodines LIKE
  const res2 = mockRes();
  await publicHandler(db)(req({'x-api-key': key}, {q: '%'}), res2);
  assert.deepEqual(res2.body.data, []);
});

test('regenerar invalida la anterior; revocar deja 401 sin filtrar datos', async () => {
  const db = fakeDb();
  const first = await generateKey(db);
  const second = await generateKey(db);
  assert.notEqual(first, second);
  const oldRes = mockRes();
  await publicHandler(db)(req({'x-api-key': first}), oldRes);
  assert.equal(oldRes.statusCode, 401);
  assert.equal(oldRes.body.data, undefined);
  const newRes = mockRes();
  await publicHandler(db)(req({'x-api-key': second}), newRes);
  assert.equal(newRes.statusCode, 200);

  const revokeRes = mockRes();
  await admin(db).revoke(asUser('owner'), revokeRes);
  assert.deepEqual(revokeRes.body, {ok: true, revoked: true});
  const afterRes = mockRes();
  await publicHandler(db)(req({'x-api-key': second}), afterRes);
  assert.equal(afterRes.statusCode, 401);
  assert.equal(afterRes.body.data, undefined);
  const statusRes = mockRes();
  await admin(db).status(asUser('owner'), statusRes);
  assert.equal(statusRes.body.configured, false);
});

test('solo owner (admin) gestiona la clave: manager y agent reciben 403', async () => {
  const db = fakeDb();
  for (const role of ['manager', 'agent']) {
    for (const action of ['generate', 'status', 'revoke']) {
      const res = mockRes();
      await admin(db)[action](asUser(role), res);
      assert.equal(res.statusCode, 403, `${role} ${action}`);
      assert.equal(res.body.code, 'KNJ_KEY_FORBIDDEN');
    }
  }
  assert.equal(db.keys.length, 0);
  // owner sí puede generar, ver estado y revocar
  await generateKey(db, 'owner');
  assert.equal(db.keys.length, 1);
  const st = mockRes();
  await admin(db).status(asUser('owner'), st);
  assert.equal(st.body.configured, true);
});

test('respaldo env sigue andando sin clave de base', async () => {
  const db = fakeDb();
  const env = {KNJ_INVENTORY_API_KEY: ENV_KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY};
  const res = mockRes();
  await publicHandler(db, env)(req({'x-api-key': ENV_KEY}), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.map(d => d.sku), ['REM-001', 'PAN-002']);
});

test('sin header o clave mala: 401 sin filtrar datos', async () => {
  const db = fakeDb();
  await generateKey(db);
  for (const headers of [{}, {'x-api-key': 'otra-clave-distinta-000000'}]) {
    const res = mockRes();
    await publicHandler(db, {KNJ_INVENTORY_API_KEY: ENV_KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY})(
      req(headers), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.data, undefined);
  }
});

test('tabla no disponible y sin env: 503; con env, el respaldo responde igual', async () => {
  const db = fakeDb();
  const handler = env => createKnjInventoryHandler({
    query: db.query, env, ensureSchema: async () => false,
    runWithTenant: async (companyId, run) => run(),
  });
  const res = mockRes();
  await handler({})(req({'x-api-key': ENV_KEY}), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.data, undefined);
  const res2 = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: ENV_KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY})(
    req({'x-api-key': ENV_KEY}), res2);
  assert.equal(res2.statusCode, 200);
});

test('regresión 2026-12-29: la tabla se crea sin FK (rol sin REFERENCES)', async () => {
  resetKnjSchemaForTests();
  const sqls = [];
  const ok = await ensureKnjKeySchema(async sql => { sqls.push(sql); return {rows: [], rowCount: 0}; });
  assert.equal(ok, true);
  const ddl = sqls.join('\n');
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS public\.crm_knj_inventory_api_keys/);
  assert.doesNotMatch(ddl, /REFERENCES/);
});

test('si ni así puede crear, el panel muestra causa exacta y SQL de una vez', async () => {
  resetKnjSchemaForTests();
  const denied = Object.assign(new Error('permission denied for schema public'), {code: '42501'});
  const admin = createKnjKeyAdminHandlers({
    query: async () => { throw denied; },
    ensureSchema: () => ensureKnjKeySchema(async () => { throw denied; }),
  });
  const res = mockRes();
  await admin.generate(
    {headers: {}, user: {id: OWNER, company_id: COMPANY, role: 'owner'}}, res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.detail, /42501: permission denied for schema public/);
  assert.match(res.body.hint, /CREATE TABLE public\.crm_knj_inventory_api_keys/);
});

test('flujo completo 2026-12-29: generar verifica sin tenant y la clave exacta entra; truncada da huella', async () => {
  const db = fakeDb();
  const res = mockRes();
  await admin(db).generate(asUser('owner'), res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.verified, true);
  assert.equal(res.body.key_length, 47);
  assert.match(res.body.key, /^knj_[A-Za-z0-9_-]{43}$/);
  assert.equal(res.body.fingerprint, hashKnjKey(res.body.key).slice(-6));
  assert.equal(res.body.company_id, COMPANY);
  // status expone la misma huella, nunca la clave ni el hash completo
  const st = mockRes();
  await admin(db).status(asUser('owner'), st);
  assert.equal(st.body.fingerprint, res.body.fingerprint);
  assert.ok(!JSON.stringify(st.body).includes(res.body.key));
  // endpoint con la clave exacta copiada: 200
  const ok = mockRes();
  await publicHandler(db)(req({'x-api-key': res.body.key}), ok);
  assert.equal(ok.statusCode, 200);
  // copia truncada (el 401 en vivo): 401 con diagnóstico seguro
  const cut = mockRes();
  await publicHandler(db)(req({'x-api-key': res.body.key.slice(0, 40)}), cut);
  assert.equal(cut.statusCode, 401);
  assert.equal(cut.body.reason, 'clave_no_encontrada');
  assert.equal(cut.body.provided_length, 40);
  assert.equal(cut.body.provided_format_ok, false);
  assert.notEqual(cut.body.provided_fingerprint, res.body.fingerprint);
});

test('si la clave guardada no se ve sin tenant, generar falla exacto y no entrega clave muerta', async () => {
  const db = fakeDb();
  // Simula RLS/base distinta: el lookup por hash no devuelve la fila.
  const blindQuery = async (sql, args = []) => {
    if (/FROM public\.crm_knj_inventory_api_keys WHERE key_hash=\$1/.test(sql))
      return {rows: [], rowCount: 0};
    return db.query(sql, args);
  };
  const res = mockRes();
  await createKnjKeyAdminHandlers({query: blindQuery, ensureSchema: ensureOk})
    .generate(asUser('owner'), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, 'KNJ_KEY_VERIFY_FAILED');
  assert.equal(res.body.key, undefined);
  assert.match(res.body.fingerprint, /^[a-f0-9]{6}$/);
});

// Regresión 2026-12-29 (huella 477b14): la clave era correcta y coincidia
// en CRM y KNJ, pero el endpoint respondia 401 y nunca registraba uso.
// Causa: registerKnjInventoryApi corria DESPUES de registerModuleRoutes /
// registerAiReceptionRoutes, routers montados en /api con r.use(auth):
// auth responde SESSION_REQUIRED a todo /api sin cookie, coincida o no
// una ruta del router, y el endpoint publico nunca se alcanzaba. Los
// tests del handler aislado no lo veian; este ejercita el ruteo real.
test('ruteo real: endpoint KNJ registrado antes que routers /api con auth', async () => {
  const express = (await import('express')).default;
  const {Router} = await import('express');
  const {readFileSync} = await import('node:fs');
  // El orden en index.js es el contrato: KNJ antes que los routers con auth.
  const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const knjAt = index.indexOf('registerKnjInventoryApi(app');
  assert.ok(knjAt > 0);
  for (const other of ['registerModuleRoutes(app', 'registerAiReceptionRoutes(app', 'registerInventoryRoutes(app'])
    assert.ok(knjAt < index.indexOf(other), `registerKnjInventoryApi debe ir antes que ${other}`);
  assert.equal(index.split('registerKnjInventoryApi(app').length - 1, 1);
  // Flujo completo por HTTP: generar -> endpoint con la clave -> 200 y uso.
  const db = fakeDb();
  const key = await generateKey(db);
  const auth = (req, res) => res.status(401).json({error: 'Session required', code: 'SESSION_REQUIRED'});
  const app = express();
  registerKnjInventoryApi(app, {auth, query: db.query, env: {}, ensureSchema: ensureOk,
    runWithTenant: async (companyId, run) => run()});
  const modules = Router(); modules.use(auth);
  modules.get('/reports', (req, res) => res.json([]));
  app.use('/api', modules);
  const srv = app.listen(0);
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const ok = await fetch(base + '/api/knj/inventory', {headers: {'X-Api-Key': key}});
    assert.equal(ok.status, 200);
    assert.ok(db.keys[0].last_used_at, 'last_used_at se registra al aceptar');
    const sinClave = await fetch(base + '/api/knj/inventory');
    assert.equal(sinClave.status, 401);
    assert.equal((await sinClave.json()).reason, 'sin_clave');
    const mala = await fetch(base + '/api/knj/inventory',
      {headers: {'X-Api-Key': 'knj_' + 'a'.repeat(43)}});
    assert.equal(mala.status, 401);
    const malaBody = await mala.json();
    assert.equal(malaBody.reason, 'clave_no_encontrada');
    assert.match(malaBody.provided_fingerprint, /^[a-f0-9]{6}$/);
    // Revocada: motivo propio, sin caer al fallback env.
    const rev = mockRes();
    await admin(db).revoke(asUser('owner'), rev);
    const revocada = await fetch(base + '/api/knj/inventory', {headers: {'X-Api-Key': key}});
    assert.equal(revocada.status, 401);
    assert.equal((await revocada.json()).reason, 'revocada');
    // Sin sesion, la API de clave del panel responde 401 (auth por ruta).
    for (const method of ['GET', 'POST', 'DELETE']) {
      const sinSesion = await fetch(base + '/api/inventory/knj-key', {method});
      assert.equal(sinSesion.status, 401, method);
    }
    // El resto de /api sigue protegido por sesion.
    const protegido = await fetch(base + '/api/reports');
    assert.equal(protegido.status, 401);
    assert.equal((await protegido.json()).code, 'SESSION_REQUIRED');
  } finally { srv.close(); }
});
