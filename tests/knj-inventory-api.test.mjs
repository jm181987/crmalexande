import test from 'node:test';
import assert from 'node:assert/strict';

// db.js creates a pg Pool at import; the handler under test receives a
// fake query, so no database is touched.
process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const {createKnjInventoryHandler} = await import('../server/knj-inventory-api.js');

const KEY = 'clave-de-prueba-larga-123456';
const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ROWS = [
  {company_id: COMPANY, name: 'Remera básica', sku: 'REM-001', price: '499.00', currency: 'UYU', quantity: '12', status: 'available', image_url: '/api/public/inventory-image/abc'},
  {company_id: COMPANY, name: 'Pantalón jean', sku: 'PAN-002', price: 1299, currency: 'UYU', quantity: 3, status: 'available', image_url: 'https://cdn.example.com/pan.jpg'},
  {company_id: COMPANY, name: 'Vendido', sku: 'VEN-003', price: 10, currency: 'UYU', quantity: 0, status: 'sold', image_url: null},
  {company_id: OTHER, name: 'Remera de otra empresa', sku: 'REM-999', price: 1, currency: 'UYU', quantity: 99, status: 'available', image_url: null},
];

// Fake query honoring the SQL contract: company + status + ILIKE term.
function fakeQuery(calls) {
  return async (sql, args) => {
    calls.push({sql, args});
    assert.match(sql, /company_id=\$1/);
    assert.match(sql, /status='available'/);
    const [companyId, term, limit] = args;
    const needle = term.replace(/\\(.)/g, '$1').toLowerCase();
    const rows = ROWS.filter(r => r.company_id === companyId && r.status === 'available'
      && (!needle || r.name.toLowerCase().includes(needle) || (r.sku || '').toLowerCase().includes(needle)))
      .slice(0, limit);
    return {rows, rowCount: rows.length};
  };
}
function mockRes() {
  return {
    statusCode: 200, body: null, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
const handler = (env, calls = []) => createKnjInventoryHandler({
  query: fakeQuery(calls),
  env,
  runWithTenant: async (companyId, run) => { calls.push({tenant: companyId}); return run(); },
});
const req = (headers = {}, query = {}) => ({headers, query});

test('sin clave cargada en env: 503 sin filtrar datos', async () => {
  const res = mockRes();
  await handler({})(req({'x-api-key': KEY}), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.data, undefined);
});

test('sin header X-Api-Key: 401', async () => {
  const res = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY})(req(), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.data, undefined);
});

test('clave mala: 401', async () => {
  const res = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY})(
    req({'x-api-key': 'otra-clave-distinta-000000'}), res);
  assert.equal(res.statusCode, 401);
});

test('clave buena: solo la empresa configurada, available, forma KNJ', async () => {
  const calls = [];
  const res = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY}, calls)(
    req({'x-api-key': KEY}), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.map(d => d.sku), ['REM-001', 'PAN-002']);
  assert.deepEqual(res.body.data[0], {
    producto: 'Remera básica', sku: 'REM-001', precio: 499, stock: 12,
    moneda: 'UYU', imagen: 'https://www.grupozarko.com.br/api/public/inventory-image/abc',
  });
  assert.equal(calls[0].tenant, COMPANY);
  assert.equal(calls[1].args[0], COMPANY);
  assert.ok(calls[1].args[2] <= 50);
});

test('q filtra por nombre/SKU y escapa comodines LIKE', async () => {
  const calls = [];
  const res = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY}, calls)(
    req({'x-api-key': KEY}, {q: 'pan-002'}), res);
  assert.deepEqual(res.body.data.map(d => d.sku), ['PAN-002']);

  const res2 = mockRes();
  await handler({KNJ_INVENTORY_API_KEY: KEY, KNJ_INVENTORY_COMPANY_ID: COMPANY}, calls)(
    req({'x-api-key': KEY}, {q: '%'}), res2);
  assert.deepEqual(res2.body.data, []);
  assert.equal(calls.at(-1).args[1], '\\%');
});
