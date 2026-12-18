// Optional KNJ administrative client. No network activity on import.
const NUM=/^[1-9][0-9]{0,17}$/;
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

export function validateSettingsPatch(body){
  if(!body||typeof body!=='object'||Array.isArray(body))throw new TypeError('Invalid settings');
  const out={};
  if(body.prompt!==undefined){if(typeof body.prompt!=='string'||body.prompt.length>8000)throw new TypeError('Invalid prompt');out.prompt=body.prompt}
  if(body.ai_enabled!==undefined){if(typeof body.ai_enabled!=='boolean')throw new TypeError('Invalid ai_enabled');out.ai_enabled=body.ai_enabled}
  if(body.conversation_settings!==undefined){
    const cs=body.conversation_settings;
    if(!cs||typeof cs!=='object'||Array.isArray(cs))throw new TypeError('Invalid conversation_settings');
    const clean={};
    for(const k of ['voiceEnabled','voiceOnlyAudio','memoryEnabled','documentAnalysisEnabled','followupEnabled','followupConsentDefault'])
      if(cs[k]!==undefined){if(typeof cs[k]!=='boolean')throw new TypeError('Invalid '+k);clean[k]=cs[k]}
    for(const [k,min,max] of [['followupHours',1,720],['batchSeconds',0,60],['voiceSpeed',0.5,2]])
      if(cs[k]!==undefined){if(typeof cs[k]!=='number'||cs[k]<min||cs[k]>max)throw new TypeError('Invalid '+k);clean[k]=cs[k]}
    out.conversation_settings=clean;
  }
  if(!Object.keys(out).length)throw new TypeError('No valid settings');
  return out;
}
export function validateConfig(body){
  if(!body||body.confirm!==true)throw new TypeError('Explicit confirmation required');
  const num=v=>v===null||v===undefined||v===''?null:(NUM.test(String(v))?String(v):(()=>{throw new TypeError('Invalid numeric ID')})());
  const out={knj_company_id:num(body.knj_company_id),bot_id:num(body.bot_id),instance_id:num(body.instance_id),enabled:body.enabled===true};
  if(body.api_token!==undefined&&body.api_token!==''){
    if(typeof body.api_token!=='string'||!/^[a-fA-F0-9]{64}$/.test(body.api_token))throw new TypeError('Invalid token format');
    out.api_token=body.api_token;
  }
  return out;
}

