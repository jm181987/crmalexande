import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SESSION_REQUIRED_EVENT,
  installSessionFetchRedirect,
  isSessionAuthError,
  isSessionErrorMessage,
  sessionNotice,
} from '../src/session-redirect.js';

function fakeTarget(handler) {
  const target = new EventTarget();
  target.location = { origin: 'https://www.grupozarko.com.br' };
  target.CustomEvent = CustomEvent;
  target.fetch = handler;
  return target;
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('session codes on 401 are session auth errors, others are not', () => {
  assert.equal(isSessionAuthError(401, 'SESSION_REQUIRED'), true);
  assert.equal(isSessionAuthError(401, 'SESSION_EXPIRED'), true);
  assert.equal(isSessionAuthError(401, 'INVALID_SESSION'), true);
  assert.equal(isSessionAuthError(401, undefined), false);
  assert.equal(isSessionAuthError(403, 'SESSION_REQUIRED'), false);
  assert.equal(isSessionErrorMessage('Session required'), true);
  assert.equal(isSessionErrorMessage('Invalid credentials'), false);
  assert.match(sessionNotice('es'), /sesión venció/);
  assert.match(sessionNotice('pt'), /sessão expirou/);
});

test('a 401 SESSION_REQUIRED from the own API asks the app for the login screen', async () => {
  const target = fakeTarget(async () => jsonResponse(401, { error: 'Session required', code: 'SESSION_REQUIRED' }));
  const seen = [];
  target.addEventListener(SESSION_REQUIRED_EVENT, (e) => seen.push(e.detail.code));
  assert.equal(installSessionFetchRedirect(target), true);
  assert.equal(installSessionFetchRedirect(target), false, 'installs only once');

  const response = await target.fetch('/api/dashboard', { credentials: 'include' });
  assert.equal(response.status, 401);
  // Original body is still readable by the caller.
  assert.deepEqual(await response.json(), { error: 'Session required', code: 'SESSION_REQUIRED' });
  assert.deepEqual(seen, ['SESSION_REQUIRED']);
});

test('expired and invalid sessions also return to login', async () => {
  for (const code of ['SESSION_EXPIRED', 'INVALID_SESSION']) {
    const target = fakeTarget(async () => jsonResponse(401, { error: 'x', code }));
    const seen = [];
    target.addEventListener(SESSION_REQUIRED_EVENT, (e) => seen.push(e.detail.code));
    installSessionFetchRedirect(target);
    await target.fetch('https://www.grupozarko.com.br/api/conversations');
    assert.deepEqual(seen, [code]);
  }
});

test('wrong-password login, other errors and cross-origin calls do not redirect', async () => {
  const cases = [
    ['/api/auth/login', jsonResponse(401, { error: 'Invalid credentials' })],
    ['/api/dashboard', jsonResponse(403, { error: 'Forbidden' })],
    ['/api/dashboard', jsonResponse(500, { error: 'Session required', code: 'SESSION_REQUIRED' })],
    ['https://example.com/api/dashboard', jsonResponse(401, { error: 'Session required', code: 'SESSION_REQUIRED' })],
    ['/api/dashboard', jsonResponse(200, { ok: true })],
  ];
  for (const [url, response] of cases) {
    const target = fakeTarget(async () => response);
    let fired = false;
    target.addEventListener(SESSION_REQUIRED_EVENT, () => { fired = true; });
    installSessionFetchRedirect(target);
    await target.fetch(url);
    assert.equal(fired, false, url);
  }
});
