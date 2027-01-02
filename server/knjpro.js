import {createHmac, timingSafeEqual, createHash} from 'node:crypto';
import {createRequestCounter, routeTemplate} from './request-metrics.js';
import {KNJ_APPOINTMENT_EVENTS, validateKnjAppointmentSync} from './agenda-sync.js';
// Aggregated [req-count knj] log line per minute: CRM -> KNJ call volume
// by route template, with 429s counted separately.
const knjRequestCounter = createRequestCounter({label: 'req-count knj'});
export const knjRequestSnapshot = () => knjRequestCounter.snapshot();
// Optional KNJ administrative client. No network activity on import.
const NUM=/^[1-9][0-9]{0,17}$/;
const BASE = 'https://bots.knjpro.site/api/v1/admin';
const id = value => {
  const s = String(value);
  if (!/^[1-9][0-9]{0,17}$/.test(s)) throw new TypeError('Invalid KNJ numeric ID');
  return s;
};

// Bounded concurrency per KNJ token, shared across client instances (a new
// client is created per CRM request, so an instance-local semaphore would
// limit nothing). KNJ allows 8 concurrent messaging requests per key; the
// CRM stays well under that so sync bursts cannot starve human sends.
const knjproSlots = new Map();
export const KNJPRO_MAX_CONCURRENT = 4;
function acquireKnjproSlot(token, maxConcurrent) {
  const key = createHash('sha256').update(token).digest('hex').slice(0, 16);
  let slot = knjproSlots.get(key);
  if (!slot) { slot = {active: 0, queue: []}; knjproSlots.set(key, slot); }
  return new Promise(resolve => {
    const take = () => {
      slot.active++;
      resolve(() => {
        slot.active--;
        const next = slot.queue.shift();
        if (next) next();
        else if (!slot.active) knjproSlots.delete(key);
      });
    };
    if (slot.active < maxConcurrent) take();
    else slot.queue.push(take);
  });
}
export function parseKnjproRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, (at - now) / 1000) : null;
}
// Idempotent KNJ calls may retry after a 429: reads, the per-conversation AI
// toggle and settings/webhook writes (explicit desired state). Message sends
// (POST .../messages) are never retried: a retry could duplicate a WhatsApp
// message the customer already received.
const knjproRetryable = (method, path) =>
  method === 'GET' || method === 'HEAD' ||
  (method === 'PATCH' && /\/conversations\/[^/]+\/ai$/.test(path)) ||
  (method === 'PATCH' && /\/bots\/[^/]+\/settings$/.test(path)) ||
  (method === 'PUT' && /\/webhook$/.test(path)) ||
  // Agenda sync upsert (explicit desired state, keyed by CRM id).
  (method === 'PUT' && /\/appointments\/[^/]+$/.test(path));

export function createKnjproClient({ token, fetchImpl = globalThis.fetch,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxConcurrent = KNJPRO_MAX_CONCURRENT, maxRetries = 2 } = {}) {
  if (typeof token !== 'string' || !/^[a-fA-F0-9]{64}$/.test(token)) {
    throw new TypeError('Invalid KNJ token format');
  }
  async function requestOnce(path, { method = 'GET', body, png = false, image = false, attachment = false } = {}) {
    const release = await acquireKnjproSlot(token, Math.max(1, maxConcurrent));
    let response;
    try {
      response = await fetchImpl(BASE + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: png ? 'image/png' : image ? 'image/jpeg,image/png,image/webp'
            : attachment ? 'audio/*,video/*,image/*,application/pdf' : 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    } finally { release(); }
    knjRequestCounter.record(method + ' ' + routeTemplate(path.split('?')[0]),
      {rateLimited: response.status === 429});
    if (!response.ok) {
      const error = new Error('KNJ request failed: HTTP ' + response.status);
      error.status = response.status;
      // Stable KNJ error code (edit_expired, quote_unavailable, ...) so the
      // CRM can show a clear message instead of a bare HTTP status.
      try {
        const payload = await response.clone().json();
        const code = payload?.error?.code || payload?.code;
        if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)) error.knjCode = code;
      } catch {}
      if (response.status === 429) {
        error.code = 'knjpro_rate_limited';
        error.retryAfter = parseKnjproRetryAfter(response.headers.get('retry-after'));
      }
      throw error;
    }
    if (png) {
      if (!response.headers.get('content-type')?.startsWith('image/png')) throw new Error('Unexpected QR content type');
      return response.arrayBuffer();
    }
    if (image) {
      const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
        throw new Error('Unexpected profile photo content type');
      }
      const content = Buffer.from(await response.arrayBuffer());
      if (!content.length || content.length > 256 * 1024) throw new Error('Unexpected profile photo size');
      return {content, mime};
    }
    if (attachment) {
      const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const content = Buffer.from(await response.arrayBuffer());
      if (!content.length || content.length > 32 * 1024 * 1024) {
        throw new Error('Unexpected attachment size');
      }
      const disposition = String(response.headers.get('content-disposition') || '');
      const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
      const plain = /filename="?([^";]+)"?/i.exec(disposition);
      let filename = null;
      try { filename = star ? decodeURIComponent(star[1]) : plain?.[1] || null; } catch {}
      return {content, mime, filename};
    }
    if (response.status === 204) return {data:null};
    return response.json();
  }
  async function request(path, options = {}) {
    const method = options.method || 'GET';
    for (let attempt = 0; ; attempt++) {
      try { return await requestOnce(path, options); }
      catch (error) {
        if (error?.status !== 429 || attempt >= maxRetries || !knjproRetryable(method, path)) throw error;
        // Respect Retry-After, bounded so a CRM request never hangs for a
        // full limiter window; exponential fallback when the header is absent.
        const waitMs = error.retryAfter !== null && error.retryAfter !== undefined
          ? Math.min(10000, Math.max(250, error.retryAfter * 1000))
          : Math.min(10000, 500 * 2 ** attempt);
        await sleepImpl(waitMs);
      }
    }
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
    messageAction: (instanceId, messageId, action) => request(
      '/instances/' + id(instanceId) + '/messages/' + messageIdSegment(messageId) + '/actions',
      {method: 'POST', body: validateMessageAction(action)}),
    getMessage: (instanceId, messageId) => request('/instances/' + id(instanceId) + '/messages/' + messageIdSegment(messageId)),
    listConversations: (instanceId, options) => list('/instances/' + id(instanceId) + '/conversations', options),
    listConversationMessages: (instanceId, phone, options) => list('/instances/' + id(instanceId) + '/conversations/' + phoneSegment(phone) + '/messages', options),
    getConversationAi: (instanceId, phone) => request('/instances/' + id(instanceId) + '/conversations/' + phoneSegment(phone) + '/ai'),
    // WhatsApp profile photo preview bytes (404 = none/hidden). Contact is
    // a phone number or a LID JID (digits@lid) for LID-only contacts.
    profilePhoto: (instanceId, contact) => request(
      '/instances/' + id(instanceId) + '/conversations/' +
      (/^\d{5,20}@lid$/.test(String(contact)) ? encodeURIComponent(contact) : phoneSegment(contact)) +
      '/profile-photo', {image: true}),
    // Archived attachment bytes for one received message (audio/video/
    // image/document/sticker), by WhatsApp message id. Contact may be a
    // phone or a LID JID, same as profilePhoto.
    attachment: (instanceId, contact, messageId) => request(
      '/instances/' + id(instanceId) + '/conversations/' +
      (/^\d{5,20}@lid$/.test(String(contact)) ? encodeURIComponent(contact) : phoneSegment(contact)) +
      '/messages/' + messageIdSegment(messageId) + '/attachment', {attachment: true}),
    setConversationAi: (instanceId, phone, ai) => request('/instances/' + id(instanceId) + '/conversations/' + phoneSegment(phone) + '/ai', {method: 'PATCH', body: validateConversationAi(ai)}),
    getWebhook: instanceId => request('/instances/' + id(instanceId) + '/webhook'),
    setWebhook: (instanceId, webhook) => request('/instances/' + id(instanceId) + '/webhook', {method: 'PUT', body: validateWebhookConfig(webhook)}),
    deleteWebhook: instanceId => request('/instances/' + id(instanceId) + '/webhook', {method: 'DELETE'}),
    // Official WhatsApp channel (Meta Cloud API) for this instance,
    // configured from Zarko (owner only, see server/knjpro-admin.js).
    // Contract with knj-bot-cloud:
    //   GET  /instances/{id}/whatsapp-channel
    //   POST /instances/{id}/whatsapp-channel/official {access_token,
    //        phone_number_id, waba_id?, app_secret?, paste_all?}
    //   POST /instances/{id}/whatsapp-channel/test
    //   POST /instances/{id}/whatsapp-channel/disconnect
    // All answer the same channel shape; the Meta access token is only
    // ever sent to KNJ in the official POST body, never stored in Zarko.
    whatsappChannel: instanceId =>
      request('/instances/' + id(instanceId) + '/whatsapp-channel'),
    connectWhatsappOfficial: (instanceId, body) => request(
      '/instances/' + id(instanceId) + '/whatsapp-channel/official',
      {method: 'POST', body: validateWhatsappOfficial(body)}),
    testWhatsappChannel: instanceId => request(
      '/instances/' + id(instanceId) + '/whatsapp-channel/test',
      {method: 'POST', body: {}}),
    disconnectWhatsappChannel: instanceId => request(
      '/instances/' + id(instanceId) + '/whatsapp-channel/disconnect',
      {method: 'POST', body: {}}),
    // Agenda sync CRM -> KNJ: idempotent upsert keyed by the CRM
    // appointment id. A CRM delete pushes the same PUT with
    // status:'cancelled' (never an HTTP DELETE) so KNJ keeps the
    // cancelled record and frees the slot. Rows with source='knj'
    // are never pushed (anti-loop, see server/agenda-sync.js).
    syncAppointment: (instanceId, appointmentId, body) => request(
      '/instances/' + id(instanceId) + '/appointments/' + appointmentIdSegment(appointmentId),
      {method: 'PUT', body: validateKnjAppointmentSync(body)}),
    deleteAppointment: (instanceId, appointmentId, body) => request(
      '/instances/' + id(instanceId) + '/appointments/' + appointmentIdSegment(appointmentId),
      {method: 'PUT', body: validateKnjAppointmentSync({...body, status: 'cancelled'})}),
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
    // routing_areas: ACTIVE area names created by the user in
    // Configurar áreas for this company (knj-bot-cloud PR #46). The
    // admin route replaces any client-sent list with that company's
    // list, so Barão's bot only ever receives Barão's areas.
    if(cs.routing_areas!==undefined){
      if(!Array.isArray(cs.routing_areas)||cs.routing_areas.length>50)
        throw new TypeError('Invalid routing_areas');
      const seenAreas=new Set(),areas=[];
      for(const entry of cs.routing_areas){
        if(typeof entry!=='string')throw new TypeError('Invalid routing_areas');
        const area=entry.replace(/\s+/g,' ').trim().slice(0,60);
        if(!area)throw new TypeError('Invalid routing_areas');
        const key=area.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
        if(seenAreas.has(key))continue;
        seenAreas.add(key);areas.push(area);
      }
      clean.routing_areas=areas;
    }
    // routing_agents: CRM-informed responsible per ACTIVE user-created
    // area ([{area,agent_name,agent_id?}], max 50). The admin route
    // always replaces any client-sent list with the CRM's active areas
    // for that company, so an invented/inactive area can never be
    // pushed to the bot from here.
    if(cs.routing_agents!==undefined){
      if(!Array.isArray(cs.routing_agents)||cs.routing_agents.length>50)
        throw new TypeError('Invalid routing_agents');
      const seen=new Set(),list=[];
      for(const entry of cs.routing_agents){
        if(!entry||typeof entry!=='object'||Array.isArray(entry)||
           Object.keys(entry).some(k=>!['area','agent_name','agent_id'].includes(k)))
          throw new TypeError('Invalid routing_agents');
        const area=typeof entry.area==='string'
          ? entry.area.replace(/\s+/g,' ').trim().slice(0,60) : '';
        const agentName=typeof entry.agent_name==='string'
          ? entry.agent_name.replace(/\s+/g,' ').trim().slice(0,80) : '';
        const agentId=entry.agent_id===undefined||entry.agent_id===null
          ? null : String(entry.agent_id).trim().slice(0,64);
        if(!area||!agentName||(entry.agent_id!==undefined&&
           entry.agent_id!==null&&!agentId))
          throw new TypeError('Invalid routing_agents');
        const key=area.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
        if(seen.has(key))continue;
        seen.add(key);
        list.push({area,agent_name:agentName,...(agentId?{agent_id:agentId}:{})});
      }
      clean.routing_agents=list;
    }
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
  if(body.commercial_phone!==undefined){
    if(body.commercial_phone===null||body.commercial_phone==='')out.commercial_phone=null;
    else{const phone=normalizeKnjproPhone(body.commercial_phone);if(!phone)throw new TypeError('Invalid commercial phone');out.commercial_phone=phone}
  }
  if(body.webhook_secret!==undefined&&body.webhook_secret!==''){
    if(typeof body.webhook_secret!=='string'||body.webhook_secret.length<16||body.webhook_secret.length>256)throw new TypeError('Invalid webhook secret');
    out.webhook_secret=body.webhook_secret;
  }
  return out;
}


const appointmentIdSegment = value => {
  const s = String(value ?? '');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(s)) throw new TypeError('Invalid appointment ID');
  return encodeURIComponent(s);
};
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
const KNJ_MESSAGE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
export function validateMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new TypeError('Invalid message');
  const type = message.type ?? 'text';
  if (!['text', 'image', 'document', 'audio', 'video', 'sticker', 'ptt',
        'location', 'contact', 'reaction'].includes(type)) throw new TypeError('Invalid message type');
  // KNJ contract (knj-bot-cloud PR #52): a voice note is type:'audio' with
  // ptt:true, never type:'ptt'. Accept the CRM-internal 'ptt' kind here and
  // always emit the real KNJ shape.
  const out = {to: phoneSegment(message.to), type: type === 'ptt' ? 'audio' : type};
  if (type === 'ptt' || message.ptt === true || message.voice === true) {
    if (out.type !== 'audio') throw new TypeError('Invalid ptt');
    out.ptt = true;
  }
  if (message.quoted_message_id !== undefined && message.quoted_message_id !== null && message.quoted_message_id !== '') {
    if (typeof message.quoted_message_id !== 'string' || !KNJ_MESSAGE_ID.test(message.quoted_message_id)) throw new TypeError('Invalid quoted_message_id');
    out.quoted_message_id = message.quoted_message_id;
  }
  if (type === 'reaction') {
    // Empty reaction removes a previous reaction (WhatsApp semantics).
    if (typeof message.reaction !== 'string' || message.reaction.length > 32) throw new TypeError('Invalid reaction');
    if (typeof message.target_message_id !== 'string' || !KNJ_MESSAGE_ID.test(message.target_message_id)) throw new TypeError('Invalid target_message_id');
    out.reaction = message.reaction;
    out.target_message_id = message.target_message_id;
  } else if (type === 'location') {
    const loc = message.location && typeof message.location === 'object' ? message.location : message;
    const latitude = Number(loc.latitude ?? loc.lat), longitude = Number(loc.longitude ?? loc.lng ?? loc.lon);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new TypeError('Invalid location');
    out.location = {latitude, longitude};
    for (const field of ['name', 'address']) {
      if (loc[field] !== undefined && loc[field] !== null && loc[field] !== '') {
        if (typeof loc[field] !== 'string' || loc[field].length > 200) throw new TypeError('Invalid location ' + field);
        out.location[field] = loc[field].trim();
      }
    }
  } else if (type === 'contact') {
    const card = message.contact && typeof message.contact === 'object' ? message.contact : message;
    const name = typeof card.name === 'string' ? card.name.trim() : '';
    const phone = normalizeKnjproPhone(card.phone ?? card.number ?? card.waid);
    if (!name || name.length > 200 || !phone) throw new TypeError('Invalid contact');
    out.contact = {name, phone};
  } else if (type === 'text') {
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
  if (message.pause_ai !== undefined) {
    if (typeof message.pause_ai !== 'boolean') throw new TypeError('Invalid pause_ai');
    if (message.pause_ai) out.pause_ai = true;
  }
  for (const [field, max] of [['caption', 1024], ['filename', 200], ['mimetype', 100]]) {
    if (message[field] !== undefined && message[field] !== null && message[field] !== '') {
      if (typeof message[field] !== 'string' || message[field].length > max) throw new TypeError('Invalid ' + field);
      // KNJ: caption only on image/video/document, filename only on
      // document. Strip instead of letting KNJ reject the whole send.
      if (field === 'caption' && !['image', 'video', 'document'].includes(out.type)) continue;
      if (field === 'filename' && out.type !== 'document') continue;
      out[field] = message[field];
    }
  }
  return out;
}
export function validateMessageAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw new TypeError('Invalid action');
  const kind = action.action;
  if (!['edit', 'delete', 'forward', 'read', 'typing'].includes(kind)) throw new TypeError('Invalid action');
  const out = {action: kind};
  if (kind === 'edit') {
    if (typeof action.text !== 'string' || !action.text.trim() || action.text.length > 4096) throw new TypeError('Invalid edit text');
    out.text = action.text.trim();
  }
  if (kind === 'forward') {
    out.to = phoneSegment(action.to);
    if (action.pause_ai !== undefined) {
      if (typeof action.pause_ai !== 'boolean') throw new TypeError('Invalid pause_ai');
      if (action.pause_ai) out.pause_ai = true;
    }
  }
  if (kind === 'typing') {
    const state = action.state ?? 'composing';
    if (!['composing', 'recording', 'paused'].includes(state)) throw new TypeError('Invalid typing state');
    out.state = state;
  }
  return out;
}
export const KNJ_WEBHOOK_EVENTS = ['message.received', 'message.sent', 'message.status',
  'message.reaction', 'message.edited', 'message.deleted',
  // Agenda sync: bot bookings land in the CRM calendar (source='knj').
  ...KNJ_APPOINTMENT_EVENTS];
export function validateWebhookConfig(webhook) {
  if (!webhook || typeof webhook !== 'object' || Array.isArray(webhook)) throw new TypeError('Invalid webhook config');
  let url;
  try { url = new URL(webhook.url); } catch { throw new TypeError('Invalid webhook URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('Webhook URL must be HTTPS without credentials');
  if (typeof webhook.secret !== 'string' || webhook.secret.length < 16 || webhook.secret.length > 256) throw new TypeError('Invalid webhook secret');
  const events = webhook.events ?? KNJ_WEBHOOK_EVENTS;
  if (!Array.isArray(events) || !events.length || events.some(e => !KNJ_WEBHOOK_EVENTS.includes(e))) throw new TypeError('Invalid webhook events');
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

// --- Contact identity (name + phone) ---------------------------------------
// KNJ payloads in the wild have used several field spellings; accept them all
// on the KNJ path only. A WhatsApp LID is never treated as a phone number.
export function normalizeKnjproPhone(value) {
  if (value === null || value === undefined) return null;
  let raw = String(value).trim();
  if (!raw || /@lid(?:$|\b)/i.test(raw)) return null;
  raw = raw.replace(/@(?:s\.whatsapp\.net|c\.us)$/i, '');
  if (raw.includes('@')) return null;
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return /^\d{8,15}$/.test(digits) ? digits : null;
}
// Equivalent spellings of the same subscriber for dedupe lookups: formatting
// and the Brazilian/Argentine mobile "9" that WhatsApp sometimes omits.
export function knjproPhoneVariants(phone) {
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) return [];
  const out = new Set([normalized]);
  const br = /^55(\d{2})9(\d{8})$/.exec(normalized);
  if (br) out.add('55' + br[1] + br[2]);
  const brOld = /^55(\d{2})(\d{8})$/.exec(normalized);
  if (brOld) out.add('55' + brOld[1] + '9' + brOld[2]);
  const ar = /^549(\d{10})$/.exec(normalized);
  if (ar) out.add('54' + ar[1]);
  const arOld = /^54(\d{10})$/.exec(normalized);
  if (arOld) out.add('549' + arOld[1]);
  return [...out];
}
export function cleanKnjproName(value, phone) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const name = String(value).replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!name || /^(whatsapp|unknown|desconocido|sem nome|sin nombre)$/i.test(name)) return null;
  if (/@(?:lid|s\.whatsapp\.net|c\.us)$/i.test(name)) return null;
  const digits = name.replace(/\D/g, '');
  // A name that is just a phone number carries no identity information.
  if (/^\+?[\d\s().-]+$/.test(name) && digits.length >= 8) return null;
  if (phone && digits === phone) return null;
  return name;
}
// Update a stored name from pushName only when the stored value is a
// placeholder (empty / the phone itself) or the previous pushName we saved.
// A different real name is treated as manually edited and never overwritten.
export function shouldUpdateKnjproContactName(currentName, phone, pushName, previousPushName) {
  const next = cleanKnjproName(pushName, phone);
  if (!next) return false;
  const current = typeof currentName === 'string' ? currentName.trim() : '';
  if (current === next) return false;
  if (!current || !cleanKnjproName(current, phone)) return true;
  return !!previousPushName && current === previousPushName;
}
export function validateConversationAi(ai) {
  if (!ai || typeof ai !== 'object' || Array.isArray(ai)) throw new TypeError('Invalid AI state');
  if (typeof ai.ai_enabled !== 'boolean') throw new TypeError('Invalid ai_enabled');
  const out = {ai_enabled: ai.ai_enabled};
  if (ai.paused_until !== undefined && ai.paused_until !== null) {
    const when = new Date(ai.paused_until);
    if (!Number.isFinite(when.getTime())) throw new TypeError('Invalid paused_until');
    out.paused_until = when.toISOString();
  // Always send paused_until explicitly: null clears any previous timed
  // pause on resume instead of leaving it to the server's default handling.
  } else out.paused_until = null;
  return out;
}
export function knjproInstanceState(data) {
  const raw = data?.data && typeof data.data === 'object' ? data.data : (data || {});
  const status = String(raw.runtime_status || raw.status || raw.state || raw.connection_status || 'unknown').toLowerCase();
  const phone = normalizeKnjproPhone(raw.phone || raw.number || raw.whatsapp_number || raw.owner_jid || raw.ownerJid || raw.jid);
  const qrAvailable = raw.qr_available === true || raw.qrAvailable === true || raw.has_qr === true ||
    ['qr', 'awaiting_qr', 'waiting_qr', 'scan_qr', 'disconnected', 'stopped', 'offline'].includes(status);
  return {...raw, status, phone, qr_available: qrAvailable,
    connected: ['connected', 'open', 'online', 'ready'].includes(status)};
}

const firstString = (...values) => {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v;
  for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};
function parseKnjproTimestamp(...values) {
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    let ms = null;
    if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
      const n = Number(v);
      ms = n < 1e12 ? n * 1000 : n;
    } else {
      const parsed = Date.parse(String(v));
      if (Number.isFinite(parsed)) ms = parsed;
    }
    if (ms && ms > Date.UTC(2020, 0, 1) && ms < Date.now() + 86400000) return new Date(ms).toISOString();
  }
  return null;
}
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker', 'ptt'];
// Structured non-media payloads ride in the message body as one-line
// markers (same convention as CRM_MEDIA, no schema migration). Values are
// URI-encoded so names/previews can never break the marker or inject lines.
export const knjMarker = (kind, parts) =>
  '[CRM_' + kind + ':' + parts.map(v => encodeURIComponent(String(v ?? ''))).join(':') + ']';
const cleanMarkerText = (v, max = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
function quotedMarker(m, payload) {
  const q = [m.quoted_message, m.quotedMessage, m.quoted, payload?.quoted_message, payload?.quoted]
    .find(v => v && typeof v === 'object' && !Array.isArray(v));
  const quotedId = firstString(m.quoted_message_id, m.quotedMessageId, q?.id, q?.message_id, q?.stanza_id);
  if (!q && !quotedId) return '';
  const preview = cleanMarkerText(firstString(m.quoted_preview, q?.body, q?.text, q?.caption, q?.content,
    typeof q?.message === 'string' ? q.message : null) ||
    (q?.type ? '[' + cleanMarkerText(q.type, 30) + ']' : 'Mensaje citado'));
  const author = cleanMarkerText(firstString(q?.sender_name, q?.author, q?.push_name, q?.name) || '', 80);
  return knjMarker('QUOTED', [quotedId || '', author, preview]);
}
function locationMarker(m, payload) {
  const loc = [m.location, payload?.location].find(v => v && typeof v === 'object' && !Array.isArray(v));
  if (!loc) return '';
  const latitude = Number(loc.latitude ?? loc.lat ?? loc.degreesLatitude);
  const longitude = Number(loc.longitude ?? loc.lng ?? loc.lon ?? loc.degreesLongitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return '';
  return knjMarker('LOCATION', [latitude, longitude,
    cleanMarkerText(firstString(loc.name, loc.title) || '', 120),
    cleanMarkerText(firstString(loc.address, loc.description) || '', 200)]);
}
function contactMarker(m, payload, type) {
  // m.contact is the sender identity in the KNJ contract, never a card:
  // only an explicit card/vcard (or a contact-typed message) counts.
  const card = [m.contact_card, m.contactCard, payload?.contact_card,
    Array.isArray(m.contacts) ? m.contacts[0] : null,
    type === 'contact' || type === 'contacts' ? m.card : null]
    .find(v => v && typeof v === 'object' && !Array.isArray(v));
  const vcard = firstString(m.vcard, m.vCard, card?.vcard, payload?.vcard);
  let name = card ? firstString(card.name, card.display_name, card.displayName, card.full_name) : null;
  let phone = card ? normalizeKnjproPhone(firstString(card.phone, card.number, card.waid, card.tel)) : null;
  if (vcard) {
    name = name || (/^FN[^:\r\n]*:(.+)$/im.exec(vcard)?.[1] || '').trim() || null;
    phone = phone || normalizeKnjproPhone((/^TEL[^:\r\n]*:(.+)$/im.exec(vcard)?.[1] || '').trim());
  }
  if (!name && !phone) return '';
  return knjMarker('CONTACT', [cleanMarkerText(name || 'Contacto', 120), phone || '']);
}
function reactionMarker(m, payload, type) {
  const r = [m.reaction, payload?.reaction].find(v => v && typeof v === 'object' && !Array.isArray(v));
  const emoji = typeof m.reaction === 'string' ? m.reaction
    : firstString(r?.text, r?.emoji, r?.reaction, m.reaction_text, m.emoji);
  const target = firstString(r?.target_message_id, r?.targetMessageId, r?.message_id,
    r?.key?.id, m.target_message_id, m.reaction_target_id);
  if (type !== 'reaction' && !r && emoji === null) return '';
  if (!target) return '';
  // Empty emoji = reaction removed; keep the marker so the UI can clear it.
  // Third part = actor, so own/client reactions aggregate independently.
  const actor = r?.from_me === true || m.from_me === true || m.fromMe === true ? 'own' : 'contact';
  return knjMarker('REACTION', [cleanMarkerText(emoji || '', 32), target, actor]);
}
function normalizeKnjproMessageBody(m, payload) {
  const mediaObj = [m.media, m.attachment, m.file, payload?.media, payload?.attachment]
    .find(v => v && typeof v === 'object' && !Array.isArray(v)) || {};
  const mediaUrl = firstString(m.media_url, m.mediaUrl, m.file_url, m.fileUrl, m.download_url,
    mediaObj.url, mediaObj.media_url, mediaObj.mediaUrl, mediaObj.download_url,
    typeof m.media === 'string' ? m.media : null);
  const mime = String(firstString(m.mimetype, m.mime_type, m.mimeType, mediaObj.mimetype, mediaObj.mime_type) || '').toLowerCase();
  let type = String(firstString(m.type, m.message_type, m.media_type, mediaObj.type, mediaObj.kind) || 'text').toLowerCase();
  if (type === 'voice') type = 'ptt';
  if (type === 'audio' && (m.ptt === true || m.voice === true || mediaObj.ptt === true)) type = 'ptt';
  if (![...MEDIA_TYPES, 'text', 'location', 'contact', 'contacts', 'reaction'].includes(type)) {
    type = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video'
      : mime.startsWith('audio/') ? 'audio' : mime ? 'document' : 'text';
  }
  if (type === 'text' && mediaUrl && mime) {
    type = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video'
      : mime.startsWith('audio/') ? 'audio' : 'document';
  }
  let body = firstString(m.caption, mediaObj.caption, m.body, m.text, m.content,
    typeof m.message === 'string' ? m.message : null, m.message?.text, payload?.body, payload?.text);
  body = body ? body.trim() : '';
  // A marker-only body from our own echo must not duplicate structured lines.
  if (/^\[CRM_(MEDIA|QUOTED|LOCATION|CONTACT|REACTION):/.test(body)) body = '';
  const validMediaUrl = mediaUrl && mediaUrl.length <= 2000 && /^https:\/\/[^\s<>\[\]]+$/.test(mediaUrl)
    ? mediaUrl : null;
  // KNJ labels a caption-less media body '[Audio]'/'[Imagen]'/'[Video]'...
  // The player replaces that label; keeping it would show both.
  if (MEDIA_TYPES.includes(type) &&
      /^\[(Audio|Imagen|Video|Documento|Sticker|Archivo no compatible|WhatsApp \w+)\]$/.test(body)) body = '';
  const parts = [];
  const quoted = quotedMarker(m, payload);
  if (quoted) parts.push(quoted);
  if (body && !['reaction', 'location', 'contact', 'contacts'].includes(type)) parts.push(body);
  const reaction = reactionMarker(m, payload, type);
  if (reaction) parts.push(reaction);
  const location = locationMarker(m, payload);
  if (location) parts.push(location);
  const contact = contactMarker(m, payload, type);
  if (contact) parts.push(contact);
  if (MEDIA_TYPES.includes(type)) {
    const filename = String(firstString(m.filename, m.file_name, m.fileName, mediaObj.filename, mediaObj.name) || 'Archivo multimedia')
      .replace(/[\[\]\r\n]/g, '').slice(0, 160);
    if (validMediaUrl) {
      parts.push('[CRM_MEDIA:' + type + ':' + validMediaUrl + ':' + filename + ']');
    } else {
      // Real KNJ contract: media:{kind,mimetype,filename} with NO url. The
      // bytes stay archived in KNJ; a pending marker lets the chat render a
      // player whose source is the CRM endpoint that downloads + stores the
      // attachment on first play. Inbound only: bot/human outbound media is
      // not archived the same way and already renders from its own marker.
      const origin = String(firstString(m.origin, payload?.origin) || '').toLowerCase();
      const dir = String(m.direction ?? payload?.direction ?? '').toLowerCase();
      const outbound = ['bot', 'human', 'ai', 'assistant', 'ia', 'agent', 'crm',
        'operator', 'manual', 'campaign', 'broadcast', 'reminder', 'appointment']
        .includes(origin) || ['out', 'outbound', 'outgoing', 'sent'].includes(dir) ||
        m.from_me === true || m.fromMe === true;
      if (!outbound) parts.push('[CRM_MEDIA:' + type + ':knj-pending:' + filename + ']');
    }
  }
  if (m.deleted === true || payload?.deleted === true) {
    return {type, body: '[Mensaje eliminado]', media_url: null};
  }
  if (!parts.length) {
    parts.push('[WhatsApp ' + type + ']');
  }
  if (m.edited === true || payload?.edited === true) parts.push('[CRM_EDITED]');
  return {type, body: parts.join('\n').slice(0, 10000), media_url: validMediaUrl};
}
function knjproOrigin(m, payload, event, direction) {
  // Contract (knj-bot-cloud PR35): origin is bot|human|contact|unknown.
  const raw = String(firstString(m.origin, payload?.origin) || '').toLowerCase();
  if (['bot', 'human', 'contact', 'unknown'].includes(raw)) return raw;
  if (['ai', 'assistant', 'ia', 'followup', 'follow_up', 'follow-up'].includes(raw)) return 'bot';
  if (['agent', 'crm', 'operator', 'manual', 'campaign', 'broadcast', 'reminder', 'appointment'].includes(raw)) return 'human';
  if (direction === 'inbound') return 'contact';
  if (event === 'message.sent') return 'unknown';
  return null;
}
export function normalizeKnjproLid(...values) {
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const raw = String(v).trim();
    const match = /^(\d{5,25})(?:@lid)?$/i.exec(raw);
    if (match) return match[1];
    if (/@lid$/i.test(raw)) return raw.replace(/@lid$/i, '');
  }
  return null;
}

// Normalize a webhook payload. Returns null for anything unrecognized so the
// handler can acknowledge without inventing a contact/message. Accepts
// message.received (inbound, or outbound echoes), message.sent (bot
// outbound, visible in the CRM as <registered company> IA) and message.status.
export function normalizeKnjproWebhook(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const event = String(payload.event || payload.type || '');
  if (!KNJ_WEBHOOK_EVENTS.includes(event)) return null;
  // Appointment events are not messages: registerKnjproWebhook routes
  // them to the agenda upsert (server/agenda-sync.js) before this.
  if (KNJ_APPOINTMENT_EVENTS.includes(event)) return null;
  const instanceId = String(payload.instance_id ?? payload.instanceId ?? '');
  if (!NUM.test(instanceId)) return null;
  const m = payload.message && typeof payload.message === 'object' && !Array.isArray(payload.message)
    ? payload.message : payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data : null;
  if (!m) return null;
  const messageId = m.id ?? m.message_id ?? m.messageId;
  if (messageId === undefined || messageId === null || String(messageId).length > 128) return null;
  const contact = m.contact && typeof m.contact === 'object' ? m.contact
    : payload.contact && typeof payload.contact === 'object' ? payload.contact : {};
  const fromMe = m.from_me ?? m.fromMe ?? payload.from_me ?? payload.fromMe;
  // KNJ contract uses direction 'in'|'out' (webhook + history); accept every
  // spelling, and let an explicit origin decide when direction is absent:
  // bot/human are always outbound, contact always inbound. Without this,
  // history sync stored bot/human replies as inbound customer messages and
  // the whole thread rendered as the same person.
  const rawDirection = String(m.direction ?? payload.direction ?? '').toLowerCase();
  const rawOrigin = String(firstString(m.origin, payload?.origin) || '').toLowerCase();
  const direction = event === 'message.sent' ||
      ['out', 'outbound', 'outgoing', 'sent'].includes(rawDirection) ||
      ['bot', 'human', 'ai', 'assistant', 'ia', 'followup', 'follow_up', 'follow-up',
       'agent', 'crm', 'operator', 'manual', 'campaign', 'broadcast', 'reminder', 'appointment'].includes(rawOrigin) ||
      fromMe === true || fromMe === 'true' ? 'outbound' : 'inbound';
  // Direction-aware phone: for outbound, `from` is our own number, never the
  // contact; for inbound, `to` is our own number.
  const phone = direction === 'outbound'
    ? normalizeKnjproPhone(firstString(contact.phone, m.phone, m.to, m.recipient, m.jid, m.remoteJid, m.remote_jid,
        m.chat_id, m.contact_phone, payload.to, payload.phone,
        typeof m.contact === 'string' ? m.contact : null))
    : normalizeKnjproPhone(firstString(contact.phone, m.phone, m.from, m.jid, m.remoteJid, m.remote_jid,
        m.chat_id, m.contact_phone, m.sender_phone, m.sender?.phone, m.sender?.id,
        payload.from, payload.phone, typeof m.contact === 'string' ? m.contact : null));
  // phone is null when WhatsApp only exposes an unresolved LID; the LID is
  // kept as identity (never as a phone number) so the message stays visible
  // and merges into the real contact once KNJ resolves the number.
  const lid = phone ? normalizeKnjproLid(m.lid, contact.lid, payload.lid)
    : normalizeKnjproLid(m.lid, contact.lid, payload.lid, m.jid, m.remoteJid);
  if (event !== 'message.status' && !phone && !lid) return null;
  // pushName identifies the customer only on inbound; on outbound it would be
  // the business/bot name, so only an explicit contact name is accepted.
  const name = cleanKnjproName(firstString(contact.push_name, contact.pushName, contact.name,
    direction === 'inbound' ? firstString(m.pushName, m.push_name, m.contact_name, m.sender_name, payload.pushName, payload.push_name) : null,
    direction === 'outbound' ? firstString(m.contact_name) : null), phone);
  const {type, body, media_url} = normalizeKnjproMessageBody(m, payload);
  return {
    event,
    instance_id: instanceId,
    company_id: payload.company_id === undefined || payload.company_id === null ? null : String(payload.company_id),
    message_id: String(messageId),
    phone,
    lid: lid || null,
    name,
    direction,
    type,
    body,
    media_url,
    origin: knjproOrigin(m, payload, event, direction),
    // Optional bot routing signal for agent-area assignment.
    routing: (() => {
      const r = (m.routing && typeof m.routing === 'object' ? m.routing : null) ||
        (payload.routing && typeof payload.routing === 'object' ? payload.routing : null) || {};
      const area = firstString(r.area, r.department, r.intent, m.area, m.department,
        m.intent, payload.area, payload.department, payload.intent);
      const confidence = Number(r.confidence ?? m.routing_confidence ??
        m.intent_confidence ?? payload.routing_confidence);
      const human = r.human === true || r.human_requested === true ||
        r.needs_human === true || m.human_requested === true ||
        payload.human_requested === true ||
        ['humano', 'humana', 'human', 'persona', 'atendente']
          .includes(String(area || '').trim().toLowerCase());
      if (!area && !human) return null;
      return {area: human && !r.area && !r.department ? null
          : area ? area.slice(0, 60) : null,
        confidence: Number.isFinite(confidence) ? confidence : null,
        ...(human ? {human: true} : {})};
    })(),
    status: typeof (m.status ?? payload.status) === 'string' ? String(m.status ?? payload.status).slice(0, 40) : null,
    created_at: parseKnjproTimestamp(m.created_at, m.timestamp, m.ts, payload.created_at, payload.timestamp)
  };
}

// History sync shapes (GET .../conversations and .../conversations/{phone}/messages).
export function normalizeKnjproHistoryConversation(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const contact = row.contact && typeof row.contact === 'object' ? row.contact : {};
  const phone = normalizeKnjproPhone(firstString(contact.phone, row.phone, row.contact_phone,
    row.jid, row.remoteJid, row.remote_jid, row.chat_id,
    typeof row.contact === 'string' ? row.contact : null));
  const lid = normalizeKnjproLid(row.lid, contact.lid, phone ? null : row.jid);
  if (!phone && !lid) return null;
  const aiEnabled = typeof row.ai_enabled === 'boolean' ? row.ai_enabled
    : typeof contact.ai_enabled === 'boolean' ? contact.ai_enabled : null;
  const manual = row.manual === true || contact.manual === true;
  return {phone, lid: lid || null,
    name: cleanKnjproName(firstString(contact.push_name, contact.pushName, contact.name,
      row.pushName, row.push_name, row.name, row.contact_name), phone),
    ai_enabled: aiEnabled, manual,
    paused: manual || aiEnabled === false ? true : aiEnabled === true ? false : null,
    paused_until: parseKnjproTimestamp(row.paused_until, contact.paused_until)};
}
export function normalizeKnjproHistoryMessage(row, instanceId, fallbackPhone, fallbackName) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const event = normalizeKnjproWebhook({
    event: 'message.received', instance_id: instanceId,
    message: {...row, contact: row.contact && typeof row.contact === 'object'
      ? row.contact : {phone: fallbackPhone, name: fallbackName}}
  });
  if (!event) return null;
  // History rows without an explicit direction/origin are inbound customer
  // messages; bot rows must say so (direction/from_me/origin) per contract.
  return event;
}

// --- Config selectors (companies / bots / instances) -----------------------
// The owner picks from what the saved token can see instead of hand-typing
// numeric IDs. Each resource fails independently: a key without
// companies:read still gets bots/instances, and the panel says which scope
// is missing instead of showing a bare error.
const cleanLabel = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : null;
export function normalizeKnjproCompanies(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter(r => r && NUM.test(String(r.id ?? '')))
    .map(r => ({id: String(r.id), name: cleanLabel(r.name) || cleanLabel(r.slug),
      status: typeof r.status === 'string' ? r.status : null,
      plan: cleanLabel(r.plan)}));
}
export function normalizeKnjproBots(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter(r => r && NUM.test(String(r.id ?? '')))
    .map(r => ({id: String(r.id),
      company_id: r.company_id == null ? null : String(r.company_id),
      name: cleanLabel(r.name),
      status: typeof r.runtime_status === 'string' ? r.runtime_status
        : typeof r.status === 'string' ? r.status : 'unknown',
      enabled: r.enabled !== false}));
}
async function listAllKnjpro(fetchPage) {
  const rows = [];
  let after;
  for (let page = 0; page < 5; page++) {
    const result = await fetchPage(after);
    rows.push(...(Array.isArray(result?.data) ? result.data : []));
    after = result?.pagination?.next_after;
    if (!after) break;
  }
  return rows;
}
const optionError = error => error?.status === 401 || error?.status === 403
  ? 'forbidden_scope' : error?.status === 429 ? 'rate_limited' : 'unavailable';

// Key scope: a global/platform key can see (and therefore operate) every KNJ
// company; a company key only its own. KNJ may state this on the permissions
// endpoint; otherwise it is inferred from how many distinct companies the
// token can list. Inference never downgrades an explicit global marker, and
// seeing more than one company is always treated as global (warn + audit).
export function detectKnjproKeyScope(options = {}, permissions = null) {
  const raw = permissions?.data && typeof permissions.data === 'object'
    ? permissions.data : (permissions && typeof permissions === 'object' ? permissions : {});
  const marker = String(raw.key_scope || raw.scope || raw.type || raw.kind || '').toLowerCase();
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.map(s => String(s).toLowerCase()) : [];
  const explicitGlobal = raw.global === true || raw.is_global === true ||
    raw.global_key === true || raw.platform === true ||
    ['global', 'platform', 'admin', 'all_companies'].includes(marker) ||
    scopes.some(s => s === '*' || s === 'global' || s === 'platform' || s.startsWith('global:'));
  const visible = new Set();
  for (const c of options.companies || []) if (c?.id) visible.add(String(c.id));
  for (const b of options.bots || []) if (b?.company_id) visible.add(String(b.company_id));
  for (const i of options.instances || []) if (i?.company_id) visible.add(String(i.company_id));
  const visibleCompanyIds = [...visible].sort((a, b) => Number(a) - Number(b));
  const keyScope = explicitGlobal || visibleCompanyIds.length > 1 ? 'global'
    : visibleCompanyIds.length === 1 ? 'company' : 'unknown';
  return {key_scope: keyScope, global_key: keyScope === 'global',
    visible_company_ids: visibleCompanyIds,
    visible_company_count: visibleCompanyIds.length};
}

// Validate an owner selection against what the saved token can actually see.
// A global key may pick any visible company (e.g. Barão/bot 4 instead of
// Mathias/bot 3), but company/bot/instance must belong together and be
// visible to that token: hand-typed or stale IDs cannot silently point this
// CRM company at a KNJ company the token cannot see, or mix one company's
// bot with another's ID. When KNJ lists nothing (scope/availability), the
// selection is left unverified so a limited key with manual IDs keeps
// working exactly as before.
export function validateKnjproSelection(options = {}, selection = {}) {
  const want = v => v === null || v === undefined || v === '' ? null : String(v);
  const companyId = want(selection.knj_company_id);
  const botId = want(selection.bot_id);
  const instanceId = want(selection.instance_id);
  const companies = options.companies || [], bots = options.bots || [],
    instances = options.instances || [];
  const errors = [];
  const company = companyId ? companies.find(c => String(c.id) === companyId) || null : null;
  const bot = botId ? bots.find(b => String(b.id) === botId) || null : null;
  const instance = instanceId
    ? instances.find(i => String(i.id) === instanceId) || null : null;
  if (companyId && companies.length && !company) errors.push('company_not_visible');
  if (botId && bots.length && !bot) errors.push('bot_not_visible');
  if (instanceId && instances.length && !instance) errors.push('instance_not_visible');
  if (bot && companyId && bot.company_id && String(bot.company_id) !== companyId)
    errors.push('bot_company_mismatch');
  if (instance && companyId && instance.company_id &&
      String(instance.company_id) !== companyId) errors.push('instance_company_mismatch');
  if (instance && botId && String(instance.bot_id || instance.id) !== botId)
    errors.push('instance_bot_mismatch');
  const checked = Boolean(
    (companyId && companies.length) || (botId && bots.length) ||
    (instanceId && instances.length));
  return {ok: errors.length === 0, verified: checked && errors.length === 0,
    errors, company, bot, instance,
    ...detectKnjproKeyScope(options, options.permissions || null)};
}
// client: createKnjproClient(). Returns normalized options plus per-resource
// errors; never throws for a single resource failing.
export async function fetchKnjproOptions(client) {
  const [companies, bots, instances, permissions] = await Promise.allSettled([
    listAllKnjpro(after => client.companies({limit: 100, after})),
    listAllKnjpro(after => client.bots({limit: 100, after})),
    listAllKnjpro(after => client.instances({limit: 100, after})),
    // Optional explicit global/company marker; older KNJ deployments may
    // reject it, in which case scope is inferred from visible companies.
    typeof client.permissions === 'function'
      ? client.permissions() : Promise.reject(new Error('unsupported'))
  ]);
  const errors = {};
  if (companies.status === 'rejected') errors.companies = optionError(companies.reason);
  if (bots.status === 'rejected') errors.bots = optionError(bots.reason);
  if (instances.status === 'rejected') errors.instances = optionError(instances.reason);
  const botOptions = bots.status === 'fulfilled' ? normalizeKnjproBots(bots.value) : [];
  let instanceOptions = instances.status === 'fulfilled'
    ? filterKnjproInstances(instances.value, {}) : [];
  // In KNJ the instance is the local bot (same ID). If the key lacks
  // instances:read but can list bots, the bots are still valid instances.
  let instancesFromBots = false;
  if (!instanceOptions.length && botOptions.length) {
    instancesFromBots = true;
    instanceOptions = botOptions.map(b => ({id: b.id, bot_id: b.id,
      company_id: b.company_id, name: b.name, status: b.status,
      connected: b.status === 'connected', enabled: b.enabled}));
    if (errors.instances) errors.instances = errors.instances + '_from_bots';
  }
  // Companies the token sees only through its bots (scoped key without
  // companies:read): still offer them so the chain can start.
  let companyOptions = companies.status === 'fulfilled'
    ? normalizeKnjproCompanies(companies.value) : [];
  if (!companyOptions.length && botOptions.length) {
    const seen = new Map();
    for (const b of botOptions) if (b.company_id && !seen.has(b.company_id))
      seen.set(b.company_id, {id: b.company_id, name: null, status: null, plan: null});
    companyOptions = [...seen.values()];
    if (errors.companies) errors.companies = errors.companies + '_from_bots';
  }
  const normalized = {companies: companyOptions, bots: botOptions,
    instances: instanceOptions, instances_from_bots: instancesFromBots, errors};
  // Only the derived scope is exposed; the raw permissions payload (and the
  // token itself) never leave the backend.
  return {...normalized, ...detectKnjproKeyScope(normalized,
    permissions.status === 'fulfilled' ? permissions.value : null)};
}

// --- Official WhatsApp channel (Meta Cloud API) ---------------------------
// Minimal fields by design: access_token + phone_number_id, or one
// paste_all box with everything copied from Meta (KNJ extracts the
// values). waba_id/app_secret stay optional. Unknown fields are dropped,
// so nothing extra (and no token copy) is ever forwarded or kept.
export function validateWhatsappOfficial(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new TypeError('Invalid whatsapp official config');
  const text = (value, max, field) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.trim().length > max)
      throw new TypeError('Invalid ' + field);
    return value.trim();
  };
  const numericId = (value, field) => {
    const v = text(value === undefined || value === null ? value : String(value), 25, field);
    if (v === null) return null;
    if (!/^\d{5,25}$/.test(v)) throw new TypeError('Invalid ' + field);
    return v;
  };
  const out = {};
  const pasteAll = text(body.paste_all, 4000, 'paste_all');
  const accessToken = text(body.access_token, 2000, 'access_token');
  const phoneNumberId = numericId(body.phone_number_id, 'phone_number_id');
  const wabaId = numericId(body.waba_id, 'waba_id');
  const appSecret = text(body.app_secret, 512, 'app_secret');
  if (pasteAll) out.paste_all = pasteAll;
  if (accessToken) {
    if (accessToken.length < 20 || /\s/.test(accessToken))
      throw new TypeError('Invalid access_token');
    out.access_token = accessToken;
  }
  if (phoneNumberId) out.phone_number_id = phoneNumberId;
  if (wabaId) out.waba_id = wabaId;
  if (appSecret) out.app_secret = appSecret;
  // Either the paste-all box, or both required fields. A lone token or a
  // lone number ID can never connect: say so instead of sending a
  // half-config to KNJ.
  if (!out.paste_all && !(out.access_token && out.phone_number_id))
    throw new TypeError('Missing access_token or phone_number_id');
  return out;
}

// Whitelist the channel shape KNJ returns before it reaches the browser:
// provider/connected/verified identity/last test+error/webhook data only.
// Even if KNJ ever echoed a credential, it cannot pass through here.
export function normalizeWhatsappChannel(payload) {
  const raw = payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data : (payload && typeof payload === 'object' ? payload : {});
  const str = (value, max = 300) =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
  const provider = ['baileys', 'official'].includes(String(raw.provider || '').toLowerCase())
    ? String(raw.provider).toLowerCase() : null;
  let lastError = null;
  if (typeof raw.last_error === 'string' && raw.last_error.trim())
    lastError = {code: null, message: raw.last_error.trim().slice(0, 300)};
  else if (raw.last_error && typeof raw.last_error === 'object')
    lastError = {code: str(raw.last_error.code, 64), message: str(raw.last_error.message)};
  if (lastError && !lastError.code && !lastError.message) lastError = null;
  const webhookUrl = str(raw.webhook_url, 500);
  return {
    provider,
    connected: raw.connected === true,
    verified_number: str(raw.verified_number, 40),
    verified_name: str(raw.verified_name, 120),
    last_test_at: str(raw.last_test_at, 40),
    last_error: lastError,
    webhook_url: webhookUrl && /^https:\/\/[^\s<>]+$/.test(webhookUrl) ? webhookUrl : null,
    verify_token: str(raw.verify_token, 200),
    has_credentials: raw.has_credentials === true
  };
}
