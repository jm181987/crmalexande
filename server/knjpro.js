import {createHmac, timingSafeEqual} from 'node:crypto';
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
    if (response.status === 204) return {data:null};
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
    sendMessage: (instanceId, message) => request('/instances/' + id(instanceId) + '/messages', {method: 'POST', body: validateMessage(message)}),
    getMessage: (instanceId, messageId) => request('/instances/' + id(instanceId) + '/messages/' + messageIdSegment(messageId)),
    listConversations: (instanceId, options) => list('/instances/' + id(instanceId) + '/conversations', options),
    listConversationMessages: (instanceId, phone, options) => list('/instances/' + id(instanceId) + '/conversations/' + phoneSegment(phone) + '/messages', options),
    getWebhook: instanceId => request('/instances/' + id(instanceId) + '/webhook'),
    setWebhook: (instanceId, webhook) => request('/instances/' + id(instanceId) + '/webhook', {method: 'PUT', body: validateWebhookConfig(webhook)}),
    deleteWebhook: instanceId => request('/instances/' + id(instanceId) + '/webhook', {method: 'DELETE'}),
    action: (instanceId, action, confirm = false) => {
      if (!['start', 'stop', 'restart', 'relink'].includes(action)) throw new TypeError('Invalid action');
      if (confirm !== true) throw new Error('Explicit confirmation required');
      return request('/instances/' + id(instanceId) + '/actions', {method: 'POST', body: {action, confirm}});
    }
  });
}

// Instance discovery: KNJ lists instances as local bots (id = instance id,
// company_id, runtime_status). Filter by the company/bot the owner loaded so
// a wrong hand-typed instance ID (e.g. the company ID) can be corrected.
export function filterKnjproInstances(rows, {companyId, botId} = {}) {
  const want = v => v === null || v === undefined || v === '' ? null : String(v);
  const company = want(companyId), bot = want(botId);
  if (company && !NUM.test(company)) throw new TypeError('Invalid KNJ company ID');
  if (bot && !NUM.test(bot)) throw new TypeError('Invalid KNJ bot ID');
  return (Array.isArray(rows) ? rows : [])
    .filter(r => r && NUM.test(String(r.id ?? '')))
    .filter(r => !company || String(r.company_id ?? '') === company)
    .filter(r => !bot || String(r.id) === bot)
    .map(r => ({
      id: String(r.id), bot_id: String(r.id),
      company_id: r.company_id == null ? null : String(r.company_id),
      name: typeof r.name === 'string' ? r.name.slice(0, 100) : null,
      status: typeof r.runtime_status === 'string' ? r.runtime_status : (typeof r.status === 'string' ? r.status : 'unknown'),
      connected: (r.runtime_status || r.status) === 'connected',
      enabled: r.enabled !== false
    }));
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
  if(body.webhook_url!==undefined){
    if(body.webhook_url===null||body.webhook_url==='')out.webhook_url=null;
    else{let u;try{u=new URL(body.webhook_url)}catch{throw new TypeError('Invalid webhook URL')}if(u.protocol!=='https:'||u.username||u.password)throw new TypeError('Webhook URL must be HTTPS without credentials');out.webhook_url=u.toString()}
  }
  if(body.webhook_secret!==undefined&&body.webhook_secret!==''){
    if(typeof body.webhook_secret!=='string'||body.webhook_secret.length<16||body.webhook_secret.length>256)throw new TypeError('Invalid webhook secret');
    out.webhook_secret=body.webhook_secret;
  }
  return out;
}


const messageIdSegment = value => {
  const s = String(value ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(s)) throw new TypeError('Invalid KNJ message ID');
  return encodeURIComponent(s);
};
const phoneSegment = value => {
  const s = String(value ?? '').replace(/^\+/, '');
  if (!/^\d{8,15}$/.test(s)) throw new TypeError('Invalid phone number');
  return s;
};
export function validateMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new TypeError('Invalid message');
  const type = message.type ?? 'text';
  if (!['text', 'image', 'document', 'audio'].includes(type)) throw new TypeError('Invalid message type');
  const out = {to: phoneSegment(message.to), type};
  if (type === 'text') {
    if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 4096) throw new TypeError('Invalid message text');
    out.text = message.text.trim();
  } else {
    if (typeof message.media_url !== 'string' || message.media_url.length > 2000 || !/^https:\/\/[^\s<>\[\]]+$/.test(message.media_url)) throw new TypeError('Invalid media_url');
    out.media_url = message.media_url;
    if (message.text !== undefined) {
      if (typeof message.text !== 'string' || message.text.length > 4096) throw new TypeError('Invalid message text');
      if (message.text) out.text = message.text;
    }
  }
  for (const [field, max] of [['caption', 1024], ['filename', 200], ['mimetype', 100]]) {
    if (message[field] !== undefined && message[field] !== null && message[field] !== '') {
      if (typeof message[field] !== 'string' || message[field].length > max) throw new TypeError('Invalid ' + field);
      out[field] = message[field];
    }
  }
  return out;
}
export function validateWebhookConfig(webhook) {
  if (!webhook || typeof webhook !== 'object' || Array.isArray(webhook)) throw new TypeError('Invalid webhook config');
  let url;
  try { url = new URL(webhook.url); } catch { throw new TypeError('Invalid webhook URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('Webhook URL must be HTTPS without credentials');
  if (typeof webhook.secret !== 'string' || webhook.secret.length < 16 || webhook.secret.length > 256) throw new TypeError('Invalid webhook secret');
  const events = webhook.events ?? ['message.received', 'message.status'];
  if (!Array.isArray(events) || !events.length || events.some(e => !['message.received', 'message.status'].includes(e))) throw new TypeError('Invalid webhook events');
  if (webhook.enabled !== undefined && typeof webhook.enabled !== 'boolean') throw new TypeError('Invalid webhook enabled');
  return {url: url.toString(), secret: webhook.secret, events: [...new Set(events)], enabled: webhook.enabled !== false};
}

// Inbound webhook helpers (pure, no DB): signature verification and payload
// normalization for POST /api/webhooks/knjpro.
export function verifyKnjproSignature(webhookSecret, rawBody, signatureHeader) {
  if (!webhookSecret || typeof signatureHeader !== 'string') return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const expected = createHmac('sha256', webhookSecret).update(rawBody).digest();
  const given = Buffer.from(match[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Normalize the documented payload. Returns null for anything unrecognized so
// the handler can acknowledge without inventing a contact/message.
export function normalizeKnjproWebhook(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const event = String(payload.event || '');
  if (!['message.received', 'message.status'].includes(event)) return null;
  const instanceId = String(payload.instance_id ?? '');
  if (!NUM.test(instanceId)) return null;
  const m = payload.message;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (m.id === undefined || m.id === null || String(m.id).length > 128) return null;
  const contact = m.contact && typeof m.contact === 'object' ? m.contact : {phone: m.contact};
  const phone = String(contact.phone ?? m.to ?? '').replace(/@s\.whatsapp\.net$/, '').replace(/^\+/, '').replace(/\D/g, '');
  if (event === 'message.received' && !/^\d{8,15}$/.test(phone)) return null;
  const direction = m.direction === 'outbound' || m.direction === 'outgoing' ? 'outbound' : 'inbound';
  const type = ['text', 'image', 'document', 'audio'].includes(m.type) ? m.type : 'text';
  let body = typeof m.body === 'string' ? m.body.trim() : '';
  if (!body && typeof m.media_url === 'string' && /^https:\/\/[^\s<>\[\]]+$/.test(m.media_url) && type !== 'text') {
    const filename = String(m.filename || 'Archivo multimedia').replace(/[\[\]\r\n]/g, '').slice(0, 160);
    body = '[CRM_MEDIA:' + type + ':' + m.media_url + ':' + filename + ']';
  }
  if (!body) body = '[WhatsApp ' + type + ']';
  return {
    event,
    instance_id: instanceId,
    company_id: payload.company_id === undefined || payload.company_id === null ? null : String(payload.company_id),
    message_id: String(m.id),
    phone: /^\d{8,15}$/.test(phone) ? phone : null,
    name: String(contact.name || phone).slice(0, 200),
    direction,
    type,
    body: body.slice(0, 10000),
    status: typeof m.status === 'string' ? m.status.slice(0, 40) : null
  };
}

