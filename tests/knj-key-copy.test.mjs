import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {copyKnjKeyVerified, knjKeyFingerprint} from '../src/knj-key-copy.js';

// Regresión 2026-12-29: el panel decía «copiada (47)» porque writeText
// resolvía, pero la clave pegada en KNJ no coincidía (401, último uso:
// ninguno). Solo se puede decir «copiada» tras leer el portapapeles y
// comprobar longitud/huella/texto exactos; si no, mensaje exacto y la
// clave queda seleccionada para Ctrl+C manual.
const KEY = 'knj_' + 'A'.repeat(43); // 47 caracteres, como la clave real
const FINGERPRINT = createHash('sha256').update(KEY).digest('hex').slice(-6);
const fingerprintOf = async key => createHash('sha256').update(key).digest('hex').slice(-6);

function fakeClipboard({readBack = KEY, readError = null, writeError = null} = {}) {
  const calls = {written: [], reads: 0};
  return {
    calls,
    async writeText(value) {
      calls.written.push(value);
      if (writeError) throw writeError;
    },
    async readText() {
      calls.reads++;
      if (readError) throw readError;
      return readBack;
    },
  };
}
const copy = (clipboard, extra = {}) =>
  copyKnjKeyVerified({key: KEY, fingerprint: FINGERPRINT, clipboard, fingerprintOf, ...extra});

test('copia verificada: readText devuelve la clave exacta (47) y la huella coincide', async () => {
  const clipboard = fakeClipboard();
  const result = await copy(clipboard);
  assert.deepEqual(clipboard.calls.written, [KEY]);
  assert.equal(clipboard.calls.reads, 1);
  assert.equal(result.verified, true);
  assert.equal(result.length, 47);
  assert.equal(result.readLength, 47);
  assert.equal(result.fingerprint, FINGERPRINT);
});

test('huella del cliente = huella del servidor (sha256, últimos 6 hex)', async () => {
  assert.equal(await knjKeyFingerprint(KEY), FINGERPRINT);
});

test('readText sin permiso: write ok pero NO verificada, nunca «copiada»', async () => {
  const clipboard = fakeClipboard({readError: new Error('NotAllowedError')});
  const result = await copy(clipboard);
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'read_failed');
});

test('sin readText (contexto no seguro): no verificada', async () => {
  const result = await copy({writeText: async () => {}});
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'read_unavailable');
});

test('portapapeles truncado (el 401 en vivo): no coincide y no se dice copiada', async () => {
  const result = await copy(fakeClipboard({readBack: KEY.slice(0, 40)}));
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'mismatch');
  assert.equal(result.readLength, 40);
});

test('misma longitud pero otra clave: no verificada', async () => {
  const other = 'knj_' + 'B'.repeat(43);
  const result = await copy(fakeClipboard({readBack: other}));
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'mismatch');
});

test('huella que no coincide con la mostrada: no verificada', async () => {
  const result = await copyKnjKeyVerified({
    key: KEY, fingerprint: '000000', clipboard: fakeClipboard(), fingerprintOf,
  });
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'fingerprint_mismatch');
});

test('writeText falla y el fallback copia, pero igual exige readText exacto', async () => {
  const okClipboard = fakeClipboard({writeError: new Error('denied')});
  const ok = await copy(okClipboard, {fallbackCopy: async () => true});
  assert.equal(ok.verified, true);

  const blindClipboard = fakeClipboard({
    writeError: new Error('denied'), readError: new Error('NotAllowedError'),
  });
  const blind = await copy(blindClipboard, {fallbackCopy: async () => true});
  assert.equal(blind.verified, false);
  assert.equal(blind.reason, 'read_failed');
});

test('si ni writeText ni el fallback copian: no verificada', async () => {
  const result = await copy(fakeClipboard({writeError: new Error('denied')}),
    {fallbackCopy: async () => false});
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'write_failed');
});

test('panel: «copiada» solo en la rama verificada; si no, mensaje exacto y selección', () => {
  const panel = readFileSync(new URL('../src/inventory.jsx', import.meta.url), 'utf8');
  assert.match(panel, /copyKnjKeyVerified/);
  assert.match(panel, /no pude verificar la copia/);
  // La clave queda seleccionada para Ctrl+C manual cuando no verifica.
  assert.match(panel, /knjKeyRef\.current/);
  assert.match(panel, /\.select\(\)/);
  // Regresión: el patrón viejo decía copiada solo porque writeText resolvió.
  assert.doesNotMatch(panel, /ok\?knjT\.copied/);
  assert.match(panel, /result\.verified\)\{setKnjMsg\(knjT\.copied/);
  assert.match(panel, /else\{setKnjMsg\(knjT\.copyUnverified\)/);
});

// Regresión 2026-12-29: con clave activa, Regenerar/Revogar no hacían nada
// visible: ambos dependían de window.confirm, que Chrome puede suprimir
// («impedir diálogos adicionales») devolviendo false sin mostrar nada, y el
// botón no daba feedback. La confirmación debe ser en el panel, con estado
// «Trabajando…» y error exacto en el mensaje KNJ.
test('Regenerar/Revocar confirman en el panel, sin window.confirm', () => {
  const src = readFileSync(new URL('../src/inventory.jsx', import.meta.url), 'utf8');
  assert.ok(!src.includes('window.confirm(knjT'), 'no debe depender de window.confirm');
  assert.ok(src.includes("setKnjConfirm('regen')") && src.includes("setKnjConfirm('revoke')"));
  assert.ok(src.includes('knjT.working') && src.includes("setKnjMsg('⚠ '+e.message)"));
});
