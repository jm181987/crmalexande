import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildCompanyExport, registerCompanyData, stripSecrets} from '../server/company-data.js';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const legal = read('public/legal.html') + read('public/legal/privacidad.html');
const translations = read('public/legal-translations.js');

test('1-4: política visible con finalidad, IA y subprocesadores (es/pt)', () => {
  for (const s of ['Política de privacidad', 'Finalidad', 'ZARKO CRM IA', 'KNJ BOT CLOUD',
    'Meta Platforms', 'SendGrid', 'Telegram', 'persona física',
    'MAIKO ALEXANDRE DE MELLO DA CUNHA'])
    assert.ok(legal.includes(s), s);
  for (const s of ['Política de privacidade', 'Finalidade', 'pessoa física', 'suboperadores',
    'MAIKO ALEXANDRE DE MELLO DA CUNHA'])
    assert.ok(translations.includes(s), s);
  // Operador persona física identificado con CPF y dirección, sin mencionar a Jorge
  assert.match(legal, /CPF \d{3}\.\d{3}\.\d{3}-\d{2}/);
  assert.match(translations, /CPF \d{3}\.\d{3}\.\d{3}-\d{2}/);
  for (const f of ['public/legal.html', 'public/legal/privacidad.html',
    'public/legal/terminos.html', 'public/legal/datos.html',
    'public/legal/contacto-legal.html', 'public/legal/cookies.html',
    'public/legal/seguridad.html', 'public/legal-translations.js',
    'public/legal-i18n.js', 'public/landing-reference.html', 'public/landing-i18n.js'])
    assert.ok(!/Jorge|Marquez/.test(read(f)), f);
  assert.ok(!legal.includes('KNJ IA'));
  assert.ok(read('src/main.jsx').includes('/legal/privacidad.html')); // login enlaza
  assert.ok(read('public/landing-reference.html').includes('/legal/privacidad.html')); // footer
});

test('5: borrado veraz, sin plazos prometidos que el código no cumple', () => {
  assert.ok(legal.includes('no hay borrado automático por antigüedad'));
  assert.ok(legal.includes('desactivar no es borrar') || legal.includes('Desactivar un usuario'));
  assert.ok(legal.includes('pendiente de definir'));
});

test('6: visibilidad por rol y adjuntos no cacheables/indexables', () => {
  const q = read('server/conversation-queries.js');
  assert.ok(q.includes('canSeeConversation') && q.includes('assignee_id'));
  const ev = read('server/evolution-instances.js');
  assert.ok(ev.includes("res.set('X-Robots-Tag','noindex,nofollow')"));
});

test('7: sin testimonios inventados ni afirmación falsa de API oficial', () => {
  for (const f of ['public/landing-reference.html', 'public/landing-i18n.js', 'public/landing-full-translations.js']) {
    const t = read(f);
    assert.ok(!t.includes('Zero risco. Operamos exclusivamente'), f);
    assert.ok(!/testimonio|depoimento/i.test(t), f);
  }
});

test('8-9: baja tan fácil como el alta y renovación sin cobro automático', () => {
  assert.ok(legal.includes('No hay registro público') || read('public/legal/terminos.html').includes('No hay registro público'));
  const terminos = read('public/legal/terminos.html');
  assert.ok(terminos.includes('No hay cobro automático'));
  assert.ok(terminos.includes('aviso previo') || terminos.includes('se avisará antes'));
  assert.ok(read('src/main.jsx').includes('/company/cancellation-request'));
});

test('exportación: sin secretos y solo owner fuera de modo soporte', async () => {
  assert.deepEqual(stripSecrets({id: 1, password_hash: 'x', api_key: 'y', name: 'a'}), {id: 1, name: 'a'});
  const queryFn = async sql => sql.includes('companies')
    ? {rowCount: 1, rows: [{id: 'c1', name: 'Empresa'}]}
    : {rowCount: 1, rows: [{id: 'u1', password_hash: 'hash'}]};
  const data = await buildCompanyExport('c1', queryFn);
  assert.ok(!JSON.stringify(data).includes('hash'));
  const routes = {};
  const app = {get: (p, ...h) => routes['GET ' + p] = h, post: (p, ...h) => routes['POST ' + p] = h};
  registerCompanyData(app, {auth: (r, s, n) => n(), owner: (r, s, n) => n(),
    query: queryFn, asyncRoute: f => f, notify: null});
  const guard = routes['GET /api/company/export'][2];
  let status = 0;
  guard({user: {support_mode: true}}, {status: c => ({json: () => status = c})}, () => status = 200);
  assert.equal(status, 403);
});
