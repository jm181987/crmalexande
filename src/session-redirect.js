// Session expiry handling for the CRM dashboard.
//
// The API answers 401 with a machine-readable code when the cookie session
// is missing, expired or invalid. Instead of letting every panel paint that
// as a red "Session required" error, a single fetch wrapper notices it and
// tells the app to go back to the login screen, where the user can simply
// sign in again (the app keeps its place, so relogin returns to the module
// they were in). Wrong-password logins carry no session code and are left
// alone, as are non-API and cross-origin requests.

export const SESSION_REQUIRED_EVENT = 'crm:session-required';

export const SESSION_ERROR_CODES = new Set([
  'SESSION_REQUIRED',
  'SESSION_EXPIRED',
  'INVALID_SESSION',
]);

const SESSION_ERROR_MESSAGES = new Set([
  'Session required',
  'Session expired',
  'Invalid session',
]);

export function isSessionAuthError(status, code) {
  return status === 401 && SESSION_ERROR_CODES.has(code);
}

export function isSessionErrorMessage(message) {
  return SESSION_ERROR_MESSAGES.has(String(message || '').trim());
}

export function sessionNotice(lang) {
  return {
    es: 'Tu sesión venció. Iniciá sesión de nuevo para seguir donde estabas.',
    pt: 'Sua sessão expirou. Entre novamente para continuar de onde estava.',
    en: 'Your session expired. Log in again to continue where you left off.',
  }[lang] || 'Tu sesión venció. Iniciá sesión de nuevo para seguir donde estabas.';
}

export function installSessionFetchRedirect(target = globalThis) {
  if (!target || typeof target.fetch !== 'function') return false;
  if (target.__crmSessionFetchInstalled) return false;
  const originalFetch = target.fetch.bind(target);
  const origin = target.location?.origin;

  target.fetch = async (...args) => {
    const response = await originalFetch(...args);
    try {
      if (response.status === 401 && origin) {
        const input = args[0];
        const rawUrl = typeof input === 'string' ? input : input?.url;
        const url = new URL(rawUrl, origin);
        const isOwnApi = url.origin === origin && url.pathname.startsWith('/api/');
        if (isOwnApi && url.pathname !== '/api/auth/login') {
          const data = await response.clone().json().catch(() => null);
          if (isSessionAuthError(response.status, data?.code)) {
            target.dispatchEvent(
              new target.CustomEvent(SESSION_REQUIRED_EVENT, { detail: { code: data.code } }),
            );
          }
        }
      }
    } catch {
      // Never let session detection break the original request.
    }
    return response;
  };
  target.__crmSessionFetchInstalled = true;
  return true;
}
