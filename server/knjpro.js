// Optional KNJ administrative client. No network activity on import.
const BASE = 'https://bots.knjpro.site/api/v1/admin';
const id = value => {
  const s = String(value);
  if (!/^[1-9][0-9]{0,17}$/.test(s)) throw new TypeError('Invalid KNJ numeric ID');
  return s;
};

export function createKnjproClient({ token, fetchImpl = globalThis.fetch } = {}) {
  if (typeof token !== 'string' || !/^[a-fA-F0-9]{64}$/.test(token)) {
    throw new TypeError('Invalid KNJ token format');
  }
  async function request(path, { method = 'GET', body, png = false } = {}) {
    const response = await fetchImpl(BASE + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: png ? 'image/png' : 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) {
      const error = new Error('KNJ request failed: HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    if (png) {
      if (!response.headers.get('content-type')?.startsWith('image/png')) throw new Error('Unexpected QR content type');
      return response.arrayBuffer();
    }
    return response.json();
  }
  function list(path, { companyId, limit = 50, after } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid limit');
    const query = new URLSearchParams({ limit: String(limit) });
    if (companyId !== undefined) query.set('company_id', id(companyId));
    if (after !== undefined) {
      if (!/^\d{1,18}$/.test(String(after))) throw new TypeError('Invalid cursor');
      query.set('after', String(after));
    }
    return request(path + '?' + query);
  }
  return Object.freeze({
    permissions: () => request('/'),
    companies: ({limit, after} = {}) => list('/companies', {limit, after}),
    bots: options => list('/bots', options),
    instances: options => list('/instances', options),
    instance: instanceId => request('/instances/' + id(instanceId)),
    settings: botId => request('/bots/' + id(botId) + '/settings'),
    qr: (instanceId, format = 'json') => {
      if (!['json', 'png'].includes(format)) throw new TypeError('Invalid QR format');
      return request('/instances/' + id(instanceId) + '/qr?format=' + format, {png: format === 'png'});
    },
    createBot: body => request('/bots', {method: 'POST', body}),
    updateSettings: (botId, body) => request('/bots/' + id(botId) + '/settings', {method: 'PATCH', body}),
    action: (instanceId, action, confirm = false) => {
      if (!['start', 'stop', 'restart', 'relink'].includes(action)) throw new TypeError('Invalid action');
      if (confirm !== true) throw new Error('Explicit confirmation required');
      return request('/instances/' + id(instanceId) + '/actions', {method: 'POST', body: {action, confirm}});
    }
  });
}
