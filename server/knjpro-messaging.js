import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {query} from './db.js';
import {routeInboundByArea, routeConversationsByArea,
  maybeSendDerivationNotice, signHumanMessage} from './agent-areas.js';
import {signedMediaPath} from './media-access.js';
import {
  createKnjproClient, verifyKnjproSignature, normalizeKnjproWebhook,
  normalizeKnjproPhone, knjproPhoneVariants, cleanKnjproName,
  shouldUpdateKnjproContactName, normalizeKnjproHistoryConversation,
  normalizeKnjproHistoryMessage, knjproInstanceState
} from './knjpro.js';
import {isKnjAppointmentEvent, mapKnjAppointment, shouldPush,
  buildKnjAppointmentPayload} from './agenda-sync.js';
export {verifyKnjproSignature, normalizeKnjproWebhook};

// KNJ BOT CLOUD as an optional WhatsApp messaging provider.
// Disabled unless KNJPRO_ENABLED=true AND the company has a complete config
// (enabled + instance_id + token) in crm_knjpro_settings. Evolution stays the
// default provider; nothing here runs on import, and every route/helper in
// this module is only reached when provider='knjpro' (or via the signed KNJ
// webhook), so Evolution/BuilderBot behaviour is untouched.
const NUM = /^[1-9][0-9]{0,17}$/;
const secret = () => process.env.KNJPRO_ENCRYPTION_KEY || '';
const key = () => {
  if (secret().length < 32) throw Object.assign(new Error('KNJPRO_ENCRYPTION_KEY missing'), {status: 503});
  return createHash('sha256').update(secret()).digest();
};
export const encryptKnjproValue = s => {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const v = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return [iv.toString('hex'), c.getAuthTag().toString('hex'), v.toString('hex')].join(':');
};
export const decryptKnjproValue = s => {
  const [iv, tag, data] = String(s).split(':');
  const c = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'hex'));
  c.setAuthTag(Buffer.from(tag, 'hex'));
  return Buffer.concat([c.update(Buffer.from(data, 'hex')), c.final()]).toString('utf8');
};

export const knjproGloballyEnabled = () => process.env.KNJPRO_ENABLED === 'true';
// Self-heal the bot's active-areas directory: areas created/loaded in
// Zarko after the last Configurar áreas / KNJ config save never reached
// the bot, so it had an empty list and emitted no routing at all.
// Throttled per company, fire-and-forget, never blocks ingestion.
const routingSyncAt = new Map();
export function maybeSyncRoutingAreas(companyId, queryFn) {
  const now = Date.now();
  if (now - (routingSyncAt.get(companyId) || 0) < 10 * 60 * 1000) return;
  routingSyncAt.set(companyId, now);
  import('./knj-routing-sync.js')
    .then(m => m.syncRoutingAgentsToKnj(companyId, queryFn))
    .catch(() => {});
}
const missingTableOrColumn = e => e?.code === '42P01' || e?.code === '42703';

function rowConfig(c) {
  return {
    source: 'db',
    enabled: c.enabled === true,
    knj_company_id: c.knj_company_id ? String(c.knj_company_id) : null,
    bot_id: c.bot_id ? String(c.bot_id) : null,
    instance_id: c.instance_id ? String(c.instance_id) : null,
    token: c.api_token_encrypted ? decryptKnjproValue(c.api_token_encrypted) : null,
    webhook_url: c.webhook_url || null,
    webhook_secret: c.webhook_secret_encrypted ? decryptKnjproValue(c.webhook_secret_encrypted) : null,
    commercial_phone: normalizeKnjproPhone(c.commercial_phone || process.env.KNJPRO_COMMERCIAL_PHONE),
    // Audit metadata (scripts/knjpro-global-key.sql); absent on older schemas.
    key_scope: c.key_scope || null,
    knj_company_name: c.knj_company_name || null,
    bot_name: c.bot_name || null,
    configured_by: c.configured_by || null,
    configured_at: c.configured_at || null,
    configured_actor_mode: c.configured_actor_mode || null
  };
}

export async function knjproCompanyConfig(companyId) {
  // Newest columns first; each fallback keeps older manual SQL states working
  // (scripts/knjpro.sql -> knjpro-messaging.sql -> knjpro-parity.sql).
  const attempts = [
    'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone,key_scope,knj_company_name,bot_name,configured_by,configured_at,configured_actor_mode FROM public.crm_knjpro_settings WHERE company_id=$1',
    'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone,key_scope,knj_company_name,bot_name,configured_by,configured_at FROM public.crm_knjpro_settings WHERE company_id=$1',
    'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone FROM public.crm_knjpro_settings WHERE company_id=$1',
    'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted FROM public.crm_knjpro_settings WHERE company_id=$1',
    'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled FROM public.crm_knjpro_settings WHERE company_id=$1'
  ];
  for (const sql of attempts) {
    try {
      const r = await query(sql, [companyId]);
      if (r.rowCount) return rowConfig(r.rows[0]);
      break;
    } catch (e) {
      if (e?.code === '42P01') break;
      if (e?.code !== '42703') throw e;
    }
  }
  if (process.env.KNJPRO_CRM_COMPANY_ID && String(companyId) === process.env.KNJPRO_CRM_COMPANY_ID) {
    return {
      source: 'env', enabled: true,
      knj_company_id: process.env.KNJPRO_COMPANY_ID || null,
      bot_id: process.env.KNJPRO_BOT_ID || null,
      instance_id: process.env.KNJPRO_INSTANCE_ID || null,
      token: process.env.KNJPRO_API_TOKEN || null,
      webhook_url: process.env.KNJPRO_WEBHOOK_URL || null,
      webhook_secret: process.env.KNJPRO_WEBHOOK_SECRET || null,
      commercial_phone: normalizeKnjproPhone(process.env.KNJPRO_COMMERCIAL_PHONE)
    };
  }
  return null;
}

// Sending is ready only with the global flag plus a complete per-company config.
export const knjproMessagingReady = cfg =>
  knjproGloballyEnabled() && !!cfg?.enabled && NUM.test(cfg.instance_id || '') && !!cfg.token;
export const knjproWebhookReady = cfg => knjproMessagingReady(cfg) && !!cfg.webhook_secret;

export async function knjproMessagingStatus(companyId) {
  if (!knjproGloballyEnabled()) return {ready: false, webhook_ready: false};
  const cfg = await knjproCompanyConfig(companyId).catch(() => null);
  return {ready: knjproMessagingReady(cfg), webhook_ready: knjproWebhookReady(cfg), config: cfg};
}

export async function selectedWhatsappProvider(companyId) {
  try {
    const r = await query('SELECT provider FROM public.crm_whatsapp_provider_settings WHERE company_id=$1', [companyId]);
    return r.rows[0]?.provider || 'evolution';
  } catch (e) {
    if (e?.code === '42P01' && /crm_whatsapp_provider_settings/.test(String(e.message || ''))) return 'evolution';
    throw e;
  }
}

export const knjproExternalId = (instanceId, messageId) => 'knjpro:' + instanceId + ':' + messageId;

async function readyClient(companyId) {
  const cfg = await knjproCompanyConfig(companyId);
  if (!knjproMessagingReady(cfg)) throw Object.assign(new Error('knjpro_not_configured'), {status: 503});
  return {cfg, client: createKnjproClient({token: cfg.token})};
}
const codedSendError = e => {
  if (e?.status === 503) return e;
  // A KNJ 429 stays a 429 (with Retry-After) so callers/clients can back off
  // instead of treating it as a generic provider failure and retrying blind.
  if (e?.status === 429) return Object.assign(new Error('knjpro_rate_limited'),
    {status: 429, code: 'knjpro_rate_limited', retryAfter: e.retryAfter ?? null});
  if (e?.status) return Object.assign(new Error('knjpro_http_' + e.status),
    {status: 502, knjStatus: e.status, knjCode: e.knjCode || null});
  return e;
};
export const isKnjproRateLimited = e => e?.status === 429 || e?.code === 'knjpro_rate_limited';

// Send one message through KNJ. Returns the CRM external_id to store.
// Throws coded errors (knjpro_not_configured / knjpro_http_<status>) so batch
// workers can record a stable error_code without leaking provider bodies.
// The only KNJ target a CRM company may operate is the company/bot/instance
// its owner saved in crm_knjpro_settings. Even with a global key (which can
// see every KNJ company), sends/status/settings/webhook never take a target
// from the request: they always resolve through this saved config.
export const knjproOperationTarget = cfg => cfg ? {
  knj_company_id: cfg.knj_company_id ? String(cfg.knj_company_id) : null,
  bot_id: cfg.bot_id ? String(cfg.bot_id) : null,
  instance_id: cfg.instance_id ? String(cfg.instance_id) : null
} : null;

export async function sendKnjproMessage(companyId, message, deps = {}) {
  const {cfg, client} = deps.cfg && deps.client ? deps : await readyClient(companyId);
  const number = normalizeKnjproPhone(message?.to);
  if (!number) throw new Error('invalid_phone');
  let result;
  try {
    result = await client.sendMessage(cfg.instance_id, {...message, to: number});
  } catch (e) { throw codedSendError(e); }
  const messageId = result?.data?.id;
  return messageId === undefined || messageId === null ? null : knjproExternalId(cfg.instance_id, messageId);
}
export const sendKnjproText = (companyId, phone, text, {pauseAi = false, ...deps} = {}) =>
  sendKnjproMessage(companyId, {to: phone, type: 'text', text, ...(pauseAi ? {pause_ai: true} : {})}, deps);
export const sendKnjproMedia = (companyId, phone, media, {pauseAi = false, ...deps} = {}) =>
  sendKnjproMessage(companyId, {to: phone, ...media, ...(pauseAi ? {pause_ai: true} : {})}, deps);
// POST /instances/{id}/messages/{message_id}/actions (KNJ PR #52).
export async function sendKnjproMessageAction(companyId, knjMessageId, action, deps = {}) {
  const {cfg, client} = deps.cfg && deps.client ? deps : await readyClient(companyId);
  try {
    return await client.messageAction(cfg.instance_id, knjMessageId, action);
  } catch (e) { throw codedSendError(e); }
}
export const KNJ_ACTION_ERRORS = {
  edit_expired: 'Ya pasaron los 15 minutos para editar este mensaje en WhatsApp',
  revoke_expired: 'Ya pasaron las 48 horas para eliminar este mensaje para todos',
  forward_unavailable: 'Este mensaje no se puede reenviar (tipo no reenviable o archivo ya no disponible en KNJ)',
  invalid_destination: 'La conversación destino no existe en KNJ o no es válida para reenviar',
  message_not_found: 'KNJ no encontró ese mensaje en esta instancia',
  target_message_not_found: 'KNJ no encontró el mensaje destino en esta conversación',
  quoted_message_not_found: 'KNJ no encontró el mensaje citado en esta conversación',
  quote_unavailable: 'El mensaje citado ya no está en la caché de KNJ: reintentá sin citar',
  invalid_action_target: 'Esa acción no aplica a este mensaje'
};

// Insert an outbound KNJ message row, tagging its origin (human/ai/campaign/
// reminder/followup) when scripts/knjpro-parity.sql has been applied. If a
// message.sent echo raced ahead of this insert, claim the row for the human
// sender instead of duplicating or mislabelling it as bot.
export async function insertKnjproOutboundMessage(
  {conversationId, senderId = null, body, externalId = null, origin = null}, queryFn = query) {
  try {
    const saved = await queryFn(
      `INSERT INTO messages(conversation_id,sender_id,direction,body,external_id,knjpro_origin)
       VALUES($1,$2,'outbound',$3,$4,$5)
       ON CONFLICT (external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET sender_id=COALESCE(messages.sender_id,EXCLUDED.sender_id),
                     knjpro_origin=COALESCE(EXCLUDED.knjpro_origin,messages.knjpro_origin)
       RETURNING *`,
      [conversationId, senderId, body, externalId, origin]);
    return saved.rows[0] || null;
  } catch (e) {
    if (e?.code !== '42703') throw e; // knjpro_origin column not applied yet
    const saved = await queryFn(
      `INSERT INTO messages(conversation_id,sender_id,direction,body,external_id)
       VALUES($1,$2,'outbound',$3,$4)
       ON CONFLICT (external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET sender_id=COALESCE(messages.sender_id,EXCLUDED.sender_id)
       RETURNING *`,
      [conversationId, senderId, body, externalId]);
    return saved.rows[0] || null;
  }
}

// --- Contact / conversation identity ---------------------------------------
// Find-or-create the contact by normalized phone (any formatting variant, so
// no duplicates), refresh placeholder names from pushName without ever
// overwriting a manually edited name, and find-or-create the WhatsApp
// conversation (reusing an existing Evolution/BuilderBot thread for the same
// contact, without touching its external_id).
export async function ensureKnjproContactConversation(companyId, {phone, name, lid}, queryFn = query) {
  const normalized = normalizeKnjproPhone(phone);
  const lidId = lid ? String(lid).replace(/@lid$/i, '') : null;
  if (!normalized && !lidId) return null;
  const pushName = cleanKnjproName(name, normalized);
  // A previously unresolved LID contact merges into the real number once KNJ
  // resolves it; the LID itself is never stored as a phone number.
  // Phone identity wins when KNJ resolved the number: reusing the phone
  // contact (and attaching the LID to it below) keeps one thread; the
  // LID-only contact from earlier unresolved events is merged at read time.
  let contact = normalized ? await queryFn(
    `SELECT id,name,phone,custom_fields->>'whatsapp_push_name' AS push_name FROM contacts
     WHERE company_id=$1 AND regexp_replace(coalesce(phone,''),'[^0-9]','','g')=ANY($2::text[])
     ORDER BY created_at LIMIT 1`,
    [companyId, knjproPhoneVariants(normalized)]) : {rowCount: 0, rows: []};
  if (!contact.rowCount && lidId) contact = await queryFn(
    `SELECT id,name,phone,custom_fields->>'whatsapp_push_name' AS push_name FROM contacts
     WHERE company_id=$1 AND custom_fields->>'whatsapp_lid'=$2 ORDER BY created_at LIMIT 1`,
    [companyId, lidId]);
  if (!contact.rowCount) {
    contact = await queryFn(
      `INSERT INTO contacts(company_id,name,phone,source,custom_fields)
       VALUES($1,$2,$3,'whatsapp',$4::jsonb) RETURNING id,name,phone`,
      [companyId, pushName || normalized || 'WhatsApp', normalized,
       JSON.stringify({...(pushName ? {whatsapp_push_name: pushName} : {}),
         ...(lidId ? {whatsapp_lid: lidId} : {})})]);
  } else {
    const row = contact.rows[0];
    if (lidId) {
      await queryFn(
        `UPDATE contacts SET custom_fields=coalesce(custom_fields,'{}'::jsonb) ||
           jsonb_build_object('whatsapp_lid',$2::text) WHERE id=$1 AND company_id=$3`,
        [row.id, lidId, companyId]);
    }
    if (normalized && row.phone !== normalized) {
      // Same subscriber, different formatting (or BR/AR mobile "9"): store the
      // real normalized number KNJ reported.
      await queryFn('UPDATE contacts SET phone=$2,updated_at=now() WHERE id=$1 AND company_id=$3',
        [row.id, normalized, companyId]);
    }
    if (pushName && shouldUpdateKnjproContactName(row.name, normalized, pushName, row.push_name)) {
      await queryFn('UPDATE contacts SET name=$2,updated_at=now() WHERE id=$1 AND company_id=$3',
        [row.id, pushName, companyId]);
    }
    if (pushName && row.push_name !== pushName) {
      await queryFn(
        `UPDATE contacts SET custom_fields=coalesce(custom_fields,'{}'::jsonb) ||
           jsonb_build_object('whatsapp_push_name',$2::text) WHERE id=$1 AND company_id=$3`,
        [row.id, pushName, companyId]);
    }
  }
  const contactId = contact.rows[0].id;
  let conversation = await queryFn(
    `SELECT id,assignee_id FROM conversations
     WHERE company_id=$1 AND channel='whatsapp' AND contact_id=$2
     ORDER BY (external_id=$3) DESC, updated_at DESC LIMIT 1`,
    [companyId, contactId, normalized || ('lid:' + lidId)]);
  if (!conversation.rowCount) {
    conversation = await queryFn(
      "INSERT INTO conversations(company_id,contact_id,channel,external_id) VALUES($1,$2,'whatsapp',$3) RETURNING id,assignee_id",
      [companyId, contactId, normalized || ('lid:' + lidId)]);
    // Same routing parity as Evolution inbound: Round Robin when enabled.
    try {
      await queryFn('SELECT public.crm_assign_round_robin($1,$2)', [companyId, conversation.rows[0].id]);
      const assigned = await queryFn('SELECT assignee_id FROM conversations WHERE id=$1', [conversation.rows[0].id]);
      if (assigned.rows[0]?.assignee_id) {
        conversation.rows[0].assignee_id = assigned.rows[0].assignee_id;
        await queryFn('UPDATE contacts SET owner_id=COALESCE(owner_id,$2) WHERE id=$1 AND company_id=$3',
          [contactId, assigned.rows[0].assignee_id, companyId]);
      }
    } catch { /* round robin is optional; unassigned stays visible to managers */ }
  }
  return {contact_id: contactId, conversation_id: conversation.rows[0].id,
          assignee_id: conversation.rows[0].assignee_id || null, phone: normalized, lid: lidId};
}

// Store one normalized KNJ event (inbound, bot outbound or status echo).
// Idempotent by external_id='knjpro:{instance}:{message_id}'.

// message.reaction / message.edited / message.deleted (opt-in webhook
// events, KNJ PR #52): they mutate an existing message, they are not new
// chat messages. Reaction becomes its own marker row (chip in the UI);
// edited/deleted rewrite the target row in place. Scoped to the company
// that owns the instance (configByInstance already fail-closed upstream).
export async function storeKnjproParityEvent(companyId, event, queryFn = query) {
  const external = knjproExternalId(event.instance_id, event.message_id);
  if (event.event === 'message.reaction') {
    const identity = await ensureKnjproContactConversation(companyId, event, queryFn);
    if (!identity) return {stored: false};
    const stamp = event.created_at ? Date.parse(event.created_at) : null;
    const reactionExternal = external + ':reaction:' +
      (Number.isFinite(stamp) ? stamp : encodeURIComponent(event.body));
    const saved = await queryFn(
      `INSERT INTO messages(conversation_id,direction,body,external_id)
       VALUES($1,$2,$3,$4)
       ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [identity.conversation_id, event.direction, event.body, reactionExternal]);
    return {stored: Boolean(saved.rowCount), ...identity};
  }
  // edited / deleted: rewrite the target row (same company only).
  const existing = await queryFn(
    `SELECT m.id,m.body FROM messages m
     JOIN conversations c ON c.id=m.conversation_id
     WHERE m.external_id=$1 AND c.company_id=$2`, [external, companyId]);
  if (existing.rowCount) {
    const quotedLine = /^\[CRM_QUOTED:[^\]]*\]\n?/.exec(existing.rows[0].body || '')?.[0] || '';
    const body = event.event === 'message.deleted'
      ? '[Mensaje eliminado]'
      : quotedLine + String(event.body || '').replace(/^\[CRM_QUOTED:[^\]]*\]\n?/, '');
    await queryFn('UPDATE messages SET body=$2 WHERE id=$1', [existing.rows[0].id, body]);
    return {stored: true, updated: true};
  }
  // Target not stored yet (missed webhook): keep the event visible as the
  // message itself; history sync reconciles by external_id.
  const identity = await ensureKnjproContactConversation(companyId, event, queryFn);
  if (!identity) return {stored: false};
  const saved = await queryFn(
    `INSERT INTO messages(conversation_id,direction,body,external_id,created_at)
     VALUES($1,$2,$3,$4,COALESCE($5::timestamptz,now()))
     ON CONFLICT (external_id) WHERE external_id IS NOT NULL
     DO UPDATE SET body=EXCLUDED.body RETURNING id`,
    [identity.conversation_id, event.direction, event.body, external, event.created_at || null]);
  return {stored: Boolean(saved.rowCount), ...identity};
}

export async function storeKnjproEvent(companyId, event, {queryFn = query, countUnread = true, touchNow = false, sendDerivation = null} = {}) {
  if (!event?.phone && !event?.lid) return {stored: false};
  if (['message.reaction', 'message.edited', 'message.deleted'].includes(event.event)) {
    return storeKnjproParityEvent(companyId, event, queryFn);
  }
  const identity = await ensureKnjproContactConversation(companyId, event, queryFn);
  if (!identity) return {stored: false};
  const external = knjproExternalId(event.instance_id, event.message_id);
  let saved;
  try {
    saved = await queryFn(
      `INSERT INTO messages(conversation_id,direction,body,external_id,knjpro_origin,created_at)
       VALUES($1,$2,$3,$4,$5,COALESCE($6::timestamptz,now()))
       ON CONFLICT (external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET direction=EXCLUDED.direction,
                     knjpro_origin=CASE
                       WHEN messages.sender_id IS NOT NULL AND messages.knjpro_origin='human' THEN 'human'
                       WHEN EXCLUDED.knjpro_origin IS NULL OR EXCLUDED.knjpro_origin='unknown'
                         THEN COALESCE(messages.knjpro_origin,EXCLUDED.knjpro_origin)
                       ELSE EXCLUDED.knjpro_origin END
       RETURNING id,(xmax=0) AS inserted`,
      [identity.conversation_id, event.direction, event.body, external, event.origin || null, event.created_at || null]);
  } catch (e) {
    if (e?.code !== '42703') throw e;
    saved = await queryFn(
      `INSERT INTO messages(conversation_id,direction,body,external_id,created_at)
       VALUES($1,$2,$3,$4,COALESCE($5::timestamptz,now()))
       ON CONFLICT (external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET direction=EXCLUDED.direction
       RETURNING id,(xmax=0) AS inserted`,
      [identity.conversation_id, event.direction, event.body, external, event.created_at || null]);
  }
  if (event.status) await storeKnjproStatus(event, queryFn);
  if (saved.rows[0]?.inserted ?? saved.rowCount > 0) {
    const unread = countUnread && event.direction === 'inbound' ? 1 : 0;
    // Live webhook events touch updated_at=now() so the thread stays at the
    // top of the inbox list even if KNJ's created_at lags; history sync
    // keeps the event time so old imports do not flood the top.
    await queryFn(
      touchNow
        ? `UPDATE conversations SET unread_count=COALESCE(unread_count,0)+$2,
             updated_at=now() WHERE id=$1`
        : `UPDATE conversations SET unread_count=COALESCE(unread_count,0)+$2,
             updated_at=GREATEST(updated_at,COALESCE($3::timestamptz,now())) WHERE id=$1`,
      touchNow ? [identity.conversation_id, unread]
               : [identity.conversation_id, unread, event.created_at || null]);
  }
  const stored = Boolean(saved.rows[0]?.inserted ?? saved.rowCount > 0);
  // Agent-area routing on live inbound: classify by the chat content and
  // assign the responsible agent (or general queue). History import routes
  // once per conversation in batch after storing, below. Never blocks
  // ingestion and never overrides a manual assignment.
  // Duplicate webhook deliveries re-route exactly like BuilderBot and
  // Evolution duplicates: a retry carrying a new topic (product of
  // another area, explicit transfer, human request) must reassign even
  // when a responsible is already loaded, not only while unassigned.
  const aiOutbound = event.direction === 'outbound' &&
    ['bot', 'ai', 'followup'].includes(event.origin);
  let routing = null;
  if (touchNow) maybeSyncRoutingAreas(companyId, queryFn);
  if (touchNow && (event.direction === 'inbound' || aiOutbound)) {
    // The attending AI manages the assignment event end to end: inbound
    // classifies by its text; a bot reply's named sector (Bazar) is the
    // truth and mandates over generic inbound keywords.
    routing = await routeInboundByArea({companyId, conversationId: identity.conversation_id,
      text: event.direction === 'inbound' ? event.body : '',
      botText: aiOutbound ? event.body : '',
      signal: event.routing || null}, queryFn);
  }
  // Derivation identity: a live KNJ bot reply that assigns/derives must
  // tell the client the responsible's real name + area. The bot reply is
  // already sent, so this is one short follow-up on the same channel,
  // without pausing the AI. No agent -> nothing is invented or sent.
  let derivation = null;
  if (touchNow && aiOutbound && identity.phone) {
    derivation = await maybeSendDerivationNotice(
      {companyId, conversationId: identity.conversation_id, routing,
       botText: event.body,
       send: sendDerivation || (async text => {
         const externalId = await sendKnjproText(companyId, identity.phone, text);
         await insertKnjproOutboundMessage(
           {conversationId: identity.conversation_id, senderId: null,
            body: text, externalId, origin: 'bot'}, queryFn);
       })}, queryFn);
  }
  return {stored, ...identity, ...(derivation ? {derivation} : {})};
}

export async function storeKnjproStatus(event, queryFn = query) {
  if (!event.status) return false;
  try {
    const r = await queryFn('UPDATE messages SET delivery_status=$2 WHERE external_id=$1 RETURNING id',
      [knjproExternalId(event.instance_id, event.message_id), event.status]);
    return Boolean(r.rowCount);
  } catch (e) {
    if (e?.code === '42703') return false; // delivery_status column not applied yet
    throw e;
  }
}

// --- Per-conversation AI pause (human takeover) -----------------------------
// Contract with knj-bot-cloud (see docs/knjpro-messaging.md):
//   PATCH /instances/{id}/conversations/{phone}/ai {ai_enabled, paused_until}
//   GET   /instances/{id}/conversations/{phone}/ai -> {data:{ai_enabled,...}}
// While paused KNJ must not generate AI replies or follow-ups for that phone
// (checked at dispatch time, cancelling anything already queued), so the
// human answering from the CRM is the only responder. Local state is kept in
// crm_knjpro_contact_ai (scripts/knjpro-parity.sql); if the KNJ endpoint is
// not deployed yet (404/501) the desired state is recorded with
// remote_applied=false and surfaced honestly instead of pretending it paused.
async function readLocalAiState(companyId, phone, queryFn = query) {
  try {
    const r = await queryFn(
      'SELECT paused,paused_until,remote_applied,updated_at FROM public.crm_knjpro_contact_ai WHERE company_id=$1 AND phone=$2',
      [companyId, phone]);
    return r.rowCount ? {...r.rows[0], table_missing: false} : {paused: null, remote_applied: false, table_missing: false};
  } catch (e) {
    if (missingTableOrColumn(e)) return {paused: null, remote_applied: false, table_missing: true};
    throw e;
  }
}
async function writeLocalAiState(companyId, phone, paused, remoteApplied, userId, queryFn = query) {
  try {
    const r = await queryFn(
      `INSERT INTO public.crm_knjpro_contact_ai(company_id,phone,paused,remote_applied,updated_by)
       VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(company_id,phone) DO UPDATE SET paused=EXCLUDED.paused,
         remote_applied=EXCLUDED.remote_applied,updated_by=EXCLUDED.updated_by,updated_at=now()
       RETURNING paused,paused_until,remote_applied,updated_at`,
      [companyId, phone, paused, remoteApplied, userId || null]);
    return {...r.rows[0], table_missing: false};
  } catch (e) {
    if (missingTableOrColumn(e)) return {paused, remote_applied: remoteApplied, table_missing: true};
    throw e;
  }
}

// Selecting conversations used to call KNJ GET .../ai on every click, with
// no cache and no dedupe across tabs. Cache 30 s per company+phone and
// share one in-flight call; writes invalidate immediately.
export const KNJ_AI_STATE_CACHE_TTL_MS = 30000;
const aiStateCache = new Map();
export function invalidateKnjproAiState(companyId, phone) {
  const normalized = normalizeKnjproPhone(phone);
  if (normalized) aiStateCache.delete(companyId + ':' + normalized);
}
export async function getKnjproAiState(companyId, phone, deps = {}) {
  const normalizedPhone = normalizeKnjproPhone(phone);
  // Injected clients (tests) bypass the cache for determinism.
  if ((!deps.client || deps.useCache) && normalizedPhone) {
    const cacheKey = companyId + ':' + normalizedPhone;
    const hit = aiStateCache.get(cacheKey);
    if (hit?.pending) return hit.pending;
    if (hit && Date.now() - hit.at < KNJ_AI_STATE_CACHE_TTL_MS) return hit.value;
    const pending = getKnjproAiStateUncached(companyId, phone, deps)
      .then(value => { aiStateCache.set(cacheKey, {at: Date.now(), value}); return value; })
      .catch(e => { aiStateCache.delete(cacheKey); throw e; });
    aiStateCache.set(cacheKey, {at: Date.now(), pending});
    return pending;
  }
  return getKnjproAiStateUncached(companyId, phone, deps);
}
async function getKnjproAiStateUncached(companyId, phone, {queryFn = query, client = null, cfg = null} = {}) {
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) return {paused: null, remote_applied: false, error: 'invalid_phone'};
  const local = await readLocalAiState(companyId, normalized, queryFn);
  // Reconcile with KNJ when reachable so the toggle reflects reality even if
  // the pause was changed from the KNJ panel.
  try {
    const ready = cfg && client ? {cfg, client} : await readyClient(companyId);
    const remote = await ready.client.getConversationAi(ready.cfg.instance_id, normalized);
    const data = remote?.data || {};
    if (typeof data.ai_enabled === 'boolean' || data.manual === true) {
      const paused = data.manual === true || data.ai_enabled === false;
      const saved = await writeLocalAiState(companyId, normalized, paused, true, null, queryFn);
      return {...saved, paused, remote_applied: true, paused_until: data.paused_until || saved.paused_until || null,
        global_ai_enabled: typeof data.global_ai_enabled === 'boolean' ? data.global_ai_enabled : null,
        effective_ai_enabled: typeof data.effective_ai_enabled === 'boolean' ? data.effective_ai_enabled : null};
    }
  } catch { /* endpoint not deployed yet or KNJ unreachable: local state wins */ }
  return local;
}

export async function setKnjproAiPaused(companyId, phone, paused, userId,
  {queryFn = query, client = null, cfg = null} = {}) {
  invalidateKnjproAiState(companyId, phone);
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) throw Object.assign(new Error('invalid_phone'), {status: 400});
  const ready = cfg && client ? {cfg, client} : await readyClient(companyId);
  let remote;
  try {
    remote = await ready.client.setConversationAi(ready.cfg.instance_id, normalized,
      {ai_enabled: !paused, paused_until: null});
  } catch (e) {
    if (e?.status === 404 || e?.status === 501) {
      const saved = await writeLocalAiState(companyId, normalized, paused, false, userId, queryFn);
      return {...saved, paused, remote_applied: false, code: 'knjpro_ai_pause_unsupported'};
    }
    throw codedSendError(e);
  }
  // Verify what KNJ actually applied instead of trusting a 200: a resume
  // that KNJ did not apply (stale alias pause, global AI off) must surface
  // honestly, or the CRM shows "IA activa" while the bot stays silent.
  const remotePaused = data => data && (typeof data.ai_enabled === 'boolean' || data.manual === true)
    ? data.manual === true || data.ai_enabled === false : null;
  let data = remote?.data || {};
  let applied = remotePaused(data);
  if (applied === null || applied !== paused) {
    try {
      const check = await ready.client.getConversationAi(ready.cfg.instance_id, normalized);
      if (check?.data) { data = check.data; applied = remotePaused(data); }
    } catch { /* verification read failed: handled below as unverified */ }
  }
  const globalAiEnabled = typeof data.global_ai_enabled === 'boolean' ? data.global_ai_enabled : null;
  const effectiveAiEnabled = typeof data.effective_ai_enabled === 'boolean' ? data.effective_ai_enabled : null;
  if (applied === null) {
    const saved = await writeLocalAiState(companyId, normalized, paused, false, userId, queryFn);
    return {...saved, paused, remote_applied: false, code: 'knjpro_ai_state_unverified',
      global_ai_enabled: globalAiEnabled, effective_ai_enabled: effectiveAiEnabled};
  }
  if (applied !== paused) {
    // Record the real remote state, not the desired one.
    const saved = await writeLocalAiState(companyId, normalized, applied, true, userId, queryFn);
    return {...saved, paused: applied, remote_applied: false, code: 'knjpro_ai_state_mismatch',
      global_ai_enabled: globalAiEnabled, effective_ai_enabled: effectiveAiEnabled};
  }
  const saved = await writeLocalAiState(companyId, normalized, paused, true, userId, queryFn);
  return {...saved, paused, remote_applied: true,
    global_ai_enabled: globalAiEnabled, effective_ai_enabled: effectiveAiEnabled,
    // Conversation resumed but the bot-level AI switch is off: the next
    // message still gets no AI reply until the global switch is turned on.
    ...(paused === false && globalAiEnabled === false ? {code: 'knjpro_global_ai_disabled'} : {})};
}

// A human replying from Conversaciones takes over: pause the AI first so
// there is never a double AI+human response. If KNJ cannot apply the pause
// yet (endpoint missing) the human message still goes out and the desired
// pause is recorded; any other KNJ failure blocks the send rather than
// risking a double reply.
export async function ensureKnjproAiPausedForHuman(companyId, phone, userId, deps = {}) {
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) return {paused: null, remote_applied: false};
  const local = await readLocalAiState(companyId, normalized, deps.queryFn || query);
  if (local.paused === true && local.remote_applied === true) return local;
  return setKnjproAiPaused(companyId, normalized, true, userId, deps);
}

// Record the pause KNJ applied atomically via pause_ai:true on a human send.
export async function markKnjproAiPausedLocal(companyId, phone, userId, queryFn = query) {
  invalidateKnjproAiState(companyId, phone);
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) return {paused: null, remote_applied: false};
  const saved = await writeLocalAiState(companyId, normalized, true, true, userId, queryFn);
  return {...saved, paused: true, remote_applied: true};
}

// --- History sync ------------------------------------------------------------
// Pull conversations/messages from KNJ so bot replies, names and numbers are
// visible even if a webhook was missed. Idempotent by message id; old inbound
// messages do not inflate unread counts.
// One history sync per company at a time, and at most one start per minute:
// the panel button plus several open tabs used to fan out up to 50 KNJ
// conversation calls each and trip both rate limiters.
const historySyncState = new Map();
export const KNJ_HISTORY_SYNC_MIN_INTERVAL_MS = 5 * 60000;
export async function syncKnjproHistory(companyId, {queryFn = query, client = null, cfg = null,
  maxConversations = 30, messagesPerConversation = 50, now = Date.now()} = {}) {
  const state = historySyncState.get(companyId);
  if (state?.pending) return state.pending;
  if (state && now - state.startedAt < KNJ_HISTORY_SYNC_MIN_INTERVAL_MS) {
    return {conversations: 0, messages: 0, stored: 0, skipped: 'throttled',
      retry_after: Math.ceil((KNJ_HISTORY_SYNC_MIN_INTERVAL_MS - (now - state.startedAt)) / 1000)};
  }
  const run = (async () => {
    const ready = cfg && client ? {cfg, client} : await readyClient(companyId);
    let conversations = 0, messages = 0, stored = 0, after;
    const toRoute = new Map();
    try {
      while (conversations < maxConversations) {
        const page = await ready.client.listConversations(ready.cfg.instance_id,
          {limit: Math.min(100, maxConversations - conversations), after});
        const rows = Array.isArray(page?.data) ? page.data : [];
        if (!rows.length) break;
        for (const row of rows) {
          const identity = normalizeKnjproHistoryConversation(row);
          if (!identity) continue;
          conversations++;
          const ensured = await ensureKnjproContactConversation(companyId, identity, queryFn);
          if (ensured?.conversation_id) {
            toRoute.set(String(ensured.conversation_id),
              {conversationId: ensured.conversation_id, text: '', signal: null});
          }
          if (identity.phone && identity.paused !== null && identity.paused !== undefined) {
            await writeLocalAiState(companyId, identity.phone, identity.paused, true, null, queryFn)
              .catch(() => {});
          }
          const history = await ready.client.listConversationMessages(
            ready.cfg.instance_id, identity.phone, {limit: messagesPerConversation});
          const items = (Array.isArray(history?.data) ? history.data : [])
            .map(item => normalizeKnjproHistoryMessage(item, ready.cfg.instance_id, identity.phone, identity.name))
            .filter(Boolean)
            .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
          for (const event of items) {
            messages++;
            const result = await storeKnjproEvent(companyId, event, {queryFn, countUnread: false});
            if (result.stored) stored++;
            if (result.conversation_id &&
                (event.direction === 'inbound' ||
                 ['bot', 'ai', 'followup'].includes(event.origin))) {
              // Latest inbound + latest bot reply (its named sector
              // mandates); routing runs once per conversation after the
              // import, even if every message was already stored.
              const prev = toRoute.get(String(result.conversation_id)) ||
                {conversationId: result.conversation_id, text: '',
                 botText: '', signal: null};
              if (event.direction === 'inbound') prev.text = event.body || '';
              else prev.botText = event.body || '';
              if (event.routing) prev.signal = event.routing;
              toRoute.set(String(result.conversation_id), prev);
            }
          }
        }
        after = page?.pagination?.next_after;
        if (!after) break;
      }
    } catch (e) {
      // Partial progress is real progress: report it instead of failing the
      // whole sync (and inviting an immediate full retry) on a KNJ 429.
      if (isKnjproRateLimited(e)) {
        const routing = await routeConversationsByArea(
          companyId, [...toRoute.values()], queryFn)
          .catch(() => ({assigned: 0, general_queue: 0, no_agent: 0, skipped: toRoute.size}));
        return {conversations, messages, stored, routing, partial: true,
          rate_limited: true, retry_after: e.retryAfter ?? null};
      }
      throw e;
    }
    // Every imported chat gets a responsible by area, or general queue.
    const routing = await routeConversationsByArea(
      companyId, [...toRoute.values()], queryFn)
      .catch(() => ({assigned: 0, general_queue: 0, no_agent: 0, skipped: toRoute.size}));
    return {conversations, messages, stored, routing};
  })();
  historySyncState.set(companyId, {startedAt: now, pending: run});
  try { return await run; }
  finally {
    const current = historySyncState.get(companyId);
    if (current?.pending === run) historySyncState.set(companyId, {startedAt: current.startedAt});
  }
}

const syncThrottle = new Map();
export const KNJ_CONVERSATION_SYNC_MIN_INTERVAL_MS = 5 * 60000;
export async function syncKnjproConversation(companyId, phone, deps = {}) {
  const normalized = normalizeKnjproPhone(phone);
  if (!normalized) return {stored: 0, skipped: 'invalid_phone'};
  const throttleKey = companyId + ':' + normalized;
  const now = deps.now ?? Date.now();
  const state = syncThrottle.get(throttleKey);
  if (state?.pending) return state.pending;
  if (state && now - state.startedAt < KNJ_CONVERSATION_SYNC_MIN_INTERVAL_MS) {
    return {stored: 0, skipped: 'throttled',
      retry_after: Math.ceil((KNJ_CONVERSATION_SYNC_MIN_INTERVAL_MS - (now - state.startedAt)) / 1000)};
  }
  const run = (async () => {
    const ready = deps.cfg && deps.client ? deps : await readyClient(companyId);
    let history;
    try {
      history = await ready.client.listConversationMessages(ready.cfg.instance_id, normalized, {limit: 30});
    } catch (e) {
      // Opening a conversation must never fail (or toast) because KNJ is
      // rate-limiting history reads; webhooks keep the thread current.
      if (isKnjproRateLimited(e)) return {stored: 0, skipped: 'rate_limited', retry_after: e.retryAfter ?? null};
      throw e;
    }
    const items = (Array.isArray(history?.data) ? history.data : [])
      .map(item => normalizeKnjproHistoryMessage(item, ready.cfg.instance_id, normalized, null))
      .filter(Boolean)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    let stored = 0, latestInbound = null, latestBot = null, conversationId = null;
    for (const event of items) {
      const result = await storeKnjproEvent(companyId, event, {queryFn: deps.queryFn || query, countUnread: false});
      if (result.stored) stored++;
      if (result.conversation_id) conversationId = result.conversation_id;
      if (event.direction === 'inbound') latestInbound = event;
      else if (['bot', 'ai', 'followup'].includes(event.origin)) latestBot = event;
    }
    const routing = conversationId
      ? await routeConversationsByArea(companyId,
          [{conversationId, text: latestInbound?.body || '',
            botText: latestBot?.body || '',
            signal: latestBot?.routing || latestInbound?.routing || null}],
          deps.queryFn || query)
          .catch(() => ({assigned: 0, general_queue: 0, no_agent: 0, skipped: 1}))
      : null;
    return {messages: items.length, stored, routing};
  })();
  syncThrottle.set(throttleKey, {startedAt: now, pending: run});
  try { return await run; }
  finally {
    const current = syncThrottle.get(throttleKey);
    if (current?.pending === run) syncThrottle.set(throttleKey, {startedAt: current.startedAt});
  }
}

// --- Agenda sync (CRM Zarko <-> KNJ, sin doble reserva) ---------------------
// Schema: scripts/agenda-sync-knj.sql (Jorge lo corre manual en la base
// del CRM Zarko antes/junto al deploy). Anti-loop: las citas que entran
// por webhook quedan source='knj' y nunca se empujan de vuelta; solo se
// empuja lo creado/editado/borrado en el CRM (source != 'knj').

// KNJ -> CRM: upsert idempotente por (company_id, source, external_id).
// owner_id solo por match exacto de nombre con un usuario activo de la
// misma empresa (ambiguo o sin match -> null); contact_id por teléfono
// de la misma empresa si ya existe (nunca crea contactos duplicados).
export async function storeKnjAppointment(companyId, payload, queryFn = query) {
  const mapped = mapKnjAppointment(payload);
  if (!mapped) return {synced: false};
  let ownerId = null;
  if (mapped.person) {
    const users = await queryFn(
      'SELECT id FROM users WHERE company_id=$1 AND is_active=true AND name=$2 LIMIT 2',
      [companyId, mapped.person]);
    if (users.rowCount === 1) ownerId = users.rows[0].id;
  }
  let contactId = null;
  const variants = knjproPhoneVariants(mapped.phone);
  if (variants.length) {
    const contacts = await queryFn(
      `SELECT id FROM contacts WHERE company_id=$1
        AND regexp_replace(coalesce(phone,''),'[^0-9]','','g')=ANY($2::text[])
       ORDER BY created_at LIMIT 1`,
      [companyId, variants]);
    if (contacts.rowCount) contactId = contacts.rows[0].id;
  }
  const r = await queryFn(
    `INSERT INTO appointments(company_id,contact_id,owner_id,title,start_at,end_at,status,source,external_id,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,'knj',$8,now())
     ON CONFLICT (company_id,source,external_id) WHERE external_id IS NOT NULL
     DO UPDATE SET contact_id=COALESCE(EXCLUDED.contact_id,appointments.contact_id),
       owner_id=COALESCE(EXCLUDED.owner_id,appointments.owner_id),
       title=EXCLUDED.title,start_at=EXCLUDED.start_at,end_at=EXCLUDED.end_at,
       status=EXCLUDED.status,updated_at=now()
     RETURNING id`,
    [companyId, contactId, ownerId, mapped.title, mapped.start_at,
     mapped.end_at, mapped.status, mapped.external_id]);
  return {synced: true, id: r.rows[0]?.id || null, status: mapped.status};
}

// CRM -> KNJ: push de una cita del CRM (crear/editar; borrar = cancelled).
// Nunca lanza: la cita del CRM ya quedó guardada, un fallo de push se
// registra en log y se reporta como sync:'failed' en la respuesta API.
// Sin config KNJ (o cita source='knj') es sync:'skipped', sin ruido.
export async function syncCrmAppointmentToKnj(companyId, appointment,
  {cancelled = false, queryFn = query, cfg = null, client = null} = {}) {
  try {
    if (!shouldPush(appointment)) return {sync: 'skipped'};
    const config = cfg || await knjproCompanyConfig(companyId);
    if (!knjproMessagingReady(config) || !shouldPush(appointment, config)) {
      return {sync: 'skipped'};
    }
    let row = appointment;
    if ((row.contact_name === undefined || row.owner_name === undefined) && row.id) {
      const joined = await queryFn(
        `SELECT a.*,c.name AS contact_name,c.phone AS contact_phone,u.name AS owner_name
         FROM appointments a
         LEFT JOIN contacts c ON c.id=a.contact_id AND c.company_id=a.company_id
         LEFT JOIN users u ON u.id=a.owner_id AND u.company_id=a.company_id
         WHERE a.company_id=$1 AND a.id=$2`, [companyId, row.id]);
      if (joined.rowCount) row = {...joined.rows[0], ...row,
        contact_name: joined.rows[0].contact_name,
        contact_phone: joined.rows[0].contact_phone,
        owner_name: joined.rows[0].owner_name};
      if (!shouldPush(row)) return {sync: 'skipped'};
    }
    const body = buildKnjAppointmentPayload(row, {cancelled});
    const knj = client || createKnjproClient({token: config.token});
    const target = config.bot_id || config.instance_id;
    if (cancelled) await knj.deleteAppointment(target, row.id, body);
    else await knj.syncAppointment(target, row.id, body);
    return {sync: 'synced'};
  } catch (e) {
    console.error('[agenda-sync] push CRM->KNJ falló; la cita quedó guardada en el CRM',
      {company_id: companyId, appointment_id: appointment?.id || null,
       cancelled, status: e?.status || null, code: e?.knjCode || e?.code || null,
       message: String(e?.message || e).slice(0, 160)});
    return {sync: 'failed'};
  }
}

// --- Inbound webhook ---------------------------------------------------------

// Resolve the owning company for a KNJ instance. Fail closed if the same
// instance_id were ever configured by two companies: delivering a webhook
// to the wrong tenant is worse than dropping it.
export async function configByInstance(instanceId, queryFn = query) {
  const attempts = [
    'SELECT company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone FROM public.crm_knjpro_settings WHERE instance_id=$1 AND enabled=true',
    'SELECT company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted FROM public.crm_knjpro_settings WHERE instance_id=$1 AND enabled=true'
  ];
  for (const sql of attempts) {
    try {
      const r = await queryFn(sql, [instanceId]);
      if (r.rowCount) {
        const companies = new Set(r.rows.map(row => String(row.company_id)));
        if (companies.size > 1) return null;
        return {company_id: r.rows[0].company_id, ...rowConfig(r.rows[0])};
      }
      break;
    } catch (e) {
      if (e?.code === '42P01') return null;
      if (e?.code !== '42703') throw e;
    }
  }
  if (process.env.KNJPRO_CRM_COMPANY_ID && process.env.KNJPRO_INSTANCE_ID === String(instanceId)) {
    const cfg = await knjproCompanyConfig(process.env.KNJPRO_CRM_COMPANY_ID);
    if (cfg) return {company_id: process.env.KNJPRO_CRM_COMPANY_ID, ...cfg};
  }
  return null;
}

// Public endpoint; HMAC signature with the per-company secret is the only
// authentication. Registered before session routes with a raw body parser
// (see server/index.js) so the signature covers the exact bytes received.
export function registerKnjproWebhook(app) {
  app.post('/api/webhooks/knjpro', async (req, res) => {
    try {
      if (!knjproGloballyEnabled()) return res.sendStatus(404);
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
      let payload;
      try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return res.sendStatus(400); }
      const instanceId = String(payload?.instance_id ?? payload?.instanceId ?? '');
      const cfg = NUM.test(instanceId) ? await configByInstance(instanceId) : null;
      if (!cfg || !cfg.webhook_secret ||
          !verifyKnjproSignature(cfg.webhook_secret, rawBody, req.headers['x-knj-signature'])) {
        return res.sendStatus(401); // invalid signature: store nothing
      }
      if (payload.company_id !== undefined && payload.company_id !== null && cfg.knj_company_id &&
          String(payload.company_id) !== String(cfg.knj_company_id)) return res.sendStatus(401);
      // Agenda sync: cita del bot -> calendario CRM (source='knj', sin
      // push de vuelta). Tras HMAC + tenant, igual que los mensajes.
      if (isKnjAppointmentEvent(payload?.event || payload?.type)) {
        const result = await storeKnjAppointment(cfg.company_id, payload);
        return res.status(200).json({received: true, synced: result.synced});
      }
      const event = normalizeKnjproWebhook(payload);
      if (!event) return res.status(202).json({received: true, synced: false});
      if (event.event === 'message.status') {
        // Status for a message we have not stored yet (e.g. bot reply whose
        // message.sent was missed): store it first when the payload carries
        // enough identity/body, then apply the status.
        let updated = await storeKnjproStatus(event);
        if (!updated && (event.phone || event.lid) && event.body && !/^\[WhatsApp /.test(event.body)) {
          const result = await storeKnjproEvent(cfg.company_id, event, {countUnread: false, touchNow: true});
          updated = result.stored || await storeKnjproStatus(event);
        }
        return res.status(202).json({received: true, updated});
      }
      const result = await storeKnjproEvent(cfg.company_id, event, {touchNow: true});
      return res.status(202).json({received: true, synced: result.stored});
    } catch (e) {
      console.error('[KNJ webhook] failed', {code: e?.code, message: String(e?.message || e).slice(0, 140)});
      return res.sendStatus(500);
    }
  });
}

// --- Conversation routes (provider='knjpro' only) ----------------------------

export const MEDIA_BY_MIME = {
  'application/pdf': 'document', 'image/jpeg': 'image', 'image/png': 'image',
  'image/webp': 'image', 'image/gif': 'image', 'audio/mpeg': 'audio', 'audio/ogg': 'audio',
  'audio/mp4': 'audio', 'audio/webm': 'audio', 'audio/wav': 'audio',
  'video/mp4': 'video', 'video/webm': 'video', 'video/quicktime': 'video',
  'video/3gpp': 'video',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'text/plain': 'document', 'text/csv': 'document', 'application/zip': 'document'
};
// Per-kind caps (CRM stores bytes in PostgreSQL): clear error, never a
// silent truncation. Sticker/voice stay small like WhatsApp itself.
export const KNJ_MEDIA_MAX_BYTES = {
  image: 8 * 1024 * 1024, sticker: 1024 * 1024, audio: 16 * 1024 * 1024,
  ptt: 16 * 1024 * 1024, video: 32 * 1024 * 1024, document: 32 * 1024 * 1024
};
const zipLike = bytes => bytes[0] === 80 && bytes[1] === 75; // PK (zip/office)
const oleLike = bytes => bytes.subarray(0, 4).equals(Buffer.from([208, 207, 17, 224]));
const textLike = bytes => !bytes.subarray(0, 4096).includes(0);
export const mediaSignatureOk = (mime, bytes) => ({
  'application/pdf': bytes.subarray(0, 5).toString() === '%PDF-',
  'image/jpeg': bytes[0] === 255 && bytes[1] === 216,
  'image/png': bytes.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])),
  'image/webp': bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
  'image/gif': bytes.toString('ascii', 0, 4) === 'GIF8',
  'audio/mpeg': bytes.subarray(0, 3).toString() === 'ID3' || bytes[0] === 255,
  'audio/ogg': bytes.subarray(0, 4).toString() === 'OggS',
  'audio/mp4': bytes.toString('ascii', 4, 8) === 'ftyp',
  'audio/webm': bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])),
  'audio/wav': bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE',
  'video/mp4': bytes.toString('ascii', 4, 8) === 'ftyp',
  'video/quicktime': bytes.toString('ascii', 4, 8) === 'ftyp',
  'video/3gpp': bytes.toString('ascii', 4, 8) === 'ftyp',
  'video/webm': bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])),
  'application/zip': zipLike(bytes),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': zipLike(bytes),
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': zipLike(bytes),
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': zipLike(bytes),
  'application/msword': oleLike(bytes) || zipLike(bytes),
  'application/vnd.ms-excel': oleLike(bytes) || zipLike(bytes),
  'application/vnd.ms-powerpoint': oleLike(bytes) || zipLike(bytes),
  'text/plain': textLike(bytes),
  'text/csv': textLike(bytes)
}[mime] === true);
// Resolve a CRM message id to its KNJ message id for quote/reaction.
// Scoped to the caller's company + this conversation (agent visibility is
// already enforced by conversationForUser); a message from another tenant,
// another chat, or another KNJ instance never resolves.
export async function resolveKnjTargetMessage(req, conversationId, messageId, queryFn = query) {
  if (!messageId) return {quoted: null};
  if (typeof messageId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) {
    return {error: 'Mensaje a citar/reaccionar inválido'};
  }
  const r = await queryFn(
    `SELECT m.id,m.body,m.direction,m.external_id,u.name AS sender_name
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     LEFT JOIN users u ON u.id=m.sender_id AND u.company_id=c.company_id
     WHERE m.id=$1 AND m.conversation_id=$2 AND c.company_id=$3`,
    [messageId, conversationId, req.user.company_id]);
  const row = r.rows[0];
  if (!row) return {error: 'El mensaje a citar/reaccionar no está en esta conversación'};
  const match = /^knjpro:\d+:(.+)$/.exec(String(row.external_id || ''));
  if (!match) return {error: 'Ese mensaje todavía no tiene ID de WhatsApp (KNJ): no se puede citar ni reaccionar'};
  const preview = String(row.body || '')
    .replace(/^\[CRM_(QUOTED|REACTION|LOCATION|CONTACT):[^\]]*\]\n?/gm, '')
    .replace(/\[CRM_MEDIA:(\w+):[^\]]+\]/, '[$1]')
    .replace(/\s+/g, ' ').trim().slice(0, 240) || 'Mensaje';
  return {quoted: {knj_id: match[1], preview,
    author: row.sender_name || (row.direction === 'inbound' ? '' : '')}};
}
export const quotedMarkerLine = quoted => quoted
  ? '[CRM_QUOTED:' + [quoted.knj_id, quoted.author || '', quoted.preview]
      .map(v => encodeURIComponent(String(v ?? ''))).join(':') + ']\n' : '';

export function registerKnjproSend(app, auth) {
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

  async function conversationForUser(req) {
    const args = [req.params.id, req.user.company_id, ...(req.user.role === 'agent' ? [req.user.id] : [])];
    const c = await query(
      `SELECT c.id,c.contact_id,co.phone,co.name AS contact_name
       FROM conversations c JOIN contacts co ON co.id=c.contact_id AND co.company_id=c.company_id
       WHERE c.id=$1 AND c.company_id=$2 AND c.channel='whatsapp'` +
      (req.user.role === 'agent' ? ' AND c.assignee_id=$3' : ''), args);
    return c.rows[0] || null;
  }
  async function requireKnjproProvider(req, res) {
    if ((await selectedWhatsappProvider(req.user.company_id)) !== 'knjpro') {
      res.status(409).json({error: 'KNJ BOT CLOUD no es el proveedor activo'});
      return false;
    }
    return true;
  }
  async function optedOut(req, contactId) {
    const consent = await query(
      "SELECT opted_in FROM crm_contact_consents WHERE company_id=$1 AND contact_id=$2 AND channel='whatsapp'",
      [req.user.company_id, contactId]);
    return consent.rows[0]?.opted_in === false;
  }
  const sendError = (res, e, feature = null) => {
    // New parity features degrade with a clear message while the KNJ side
    // is not deployed yet (400/404/422/501 from KNJ), never a bare 502 and
    // never a fake success. The composer keeps the draft/quote on error.
    if (e?.knjCode && KNJ_ACTION_ERRORS[e.knjCode]) {
      return res.status(409).json({error: KNJ_ACTION_ERRORS[e.knjCode], code: e.knjCode});
    }
    if (feature && [400, 404, 422, 501].includes(e?.knjStatus)) {
      return res.status(501).json({code: 'knjpro_feature_unsupported',
        error: 'KNJ BOT CLOUD todavía no soporta ' + feature +
          ' en producción. No se envió nada; probá sin esa función o reintentá cuando KNJ se actualice.'});
    }
    if (e?.status === 429 || e?.code === 'knjpro_rate_limited') {
      if (e.retryAfter) res.setHeader('Retry-After', String(Math.ceil(e.retryAfter)));
      return res.status(429).json({error: 'Demasiadas solicitudes seguidas a KNJ. Esperá unos segundos y reintentá.',
        code: 'RATE_LIMITED', retry_after: e.retryAfter ?? null});
    }
    return e?.status === 503
      ? res.status(503).json({error: 'KNJ BOT CLOUD no está configurado para esta empresa'})
      : res.status(502).json({error: 'KNJ BOT CLOUD rechazó el mensaje'});
  };

  // Human text send. Pauses the AI first (takeover, no double reply).
  app.post('/api/conversations/:id/knjpro-send', auth, wrap(async (req, res) => {
    if (!await requireKnjproProvider(req, res)) return;
    const body = req.body?.body;
    if (typeof body !== 'string' || !body.trim() || body.length > 4096) return res.status(400).json({error: 'Mensaje inválido'});
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const number = normalizeKnjproPhone(c.phone);
    if (!number) return res.status(400).json({error: 'Número de contacto inválido'});
    if (await optedOut(req, c.contact_id)) return res.status(409).json({error: 'El contacto rechazó recibir mensajes de WhatsApp'});
    const {quoted, error: quoteError} = await resolveKnjTargetMessage(
      req, req.params.id, req.body?.quoted_message_id || null);
    if (quoteError) return res.status(400).json({error: quoteError});
    // Human takeover reply: short signature with the agent's real name.
    const signed = signHumanMessage(body, req.user.name);
    let external;
    // pause_ai:true pauses the AI atomically with the human send in KNJ:
    // no window for a double AI+human reply.
    try {
      external = await sendKnjproMessage(req.user.company_id,
        {to: number, type: 'text', text: signed, pause_ai: true,
         ...(quoted ? {quoted_message_id: quoted.knj_id} : {})});
    } catch (e) { return sendError(res, e, quoted ? 'responder citando' : null); }
    const ai = await markKnjproAiPausedLocal(req.user.company_id, number, req.user.id);
    const {markHumanReply} = await import('./human-takeover.js');
    await markHumanReply({companyId: req.user.company_id, conversationId: req.params.id, userId: req.user.id}, query);
    const saved = await insertKnjproOutboundMessage(
      {conversationId: req.params.id, senderId: req.user.id,
       body: quotedMarkerLine(quoted) + signed, externalId: external, origin: 'human'});
    await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [req.params.id]);
    res.status(201).json({...saved, ai_paused: ai.paused, ai_remote_applied: ai.remote_applied});
  }));

  // Human media send: finishes the shared chunked upload (media-start/chunk)
  // through KNJ instead of Evolution. KNJ fetches the signed public URL.
  app.post('/api/conversations/:id/knjpro-media-finish/:mediaId', auth, wrap(async (req, res) => {
    if (!uuid(req.params.mediaId)) return res.sendStatus(404);
    if (!await requireKnjproProvider(req, res)) return;
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const number = normalizeKnjproPhone(c.phone);
    if (!number) return res.status(400).json({error: 'Número de contacto inválido'});
    if (await optedOut(req, c.contact_id)) return res.status(409).json({error: 'El contacto rechazó recibir mensajes de WhatsApp'});
    const x = await query(
      "SELECT id,mime,filename,content FROM crm_chat_media WHERE id=$1 AND company_id=$2 AND conversation_id=$3 AND uploaded_by=$4 AND status='uploading'",
      [req.params.mediaId, req.user.company_id, req.params.id, req.user.id]);
    if (!x.rowCount) return res.sendStatus(404);
    const m = x.rows[0], bytes = m.content;
    if (!MEDIA_BY_MIME[m.mime] || !bytes.length || !mediaSignatureOk(m.mime, bytes)) {
      return res.status(400).json({error: 'Archivo vacío o inválido'});
    }
    // kind: sticker (webp) / ptt (voice note) ride the same upload; the
    // default kind comes from the mime. Anything else is rejected clearly.
    const requestedKind = req.body?.kind || (req.body?.ptt === true ? 'ptt' : null);
    let kind = MEDIA_BY_MIME[m.mime];
    if (requestedKind === 'sticker') {
      if (m.mime !== 'image/webp') return res.status(400).json({error: 'El sticker debe ser una imagen WebP'});
      kind = 'sticker';
    } else if (requestedKind === 'ptt') {
      if (kind !== 'audio') return res.status(400).json({error: 'La nota de voz debe ser un audio'});
      kind = 'ptt';
    } else if (requestedKind) {
      return res.status(400).json({error: 'Tipo de adjunto no admitido'});
    }
    if (bytes.length > KNJ_MEDIA_MAX_BYTES[kind]) {
      return res.status(413).json({error: 'El archivo supera el máximo de ' +
        Math.round(KNJ_MEDIA_MAX_BYTES[kind] / 1048576) + ' MB para ' + kind});
    }
    const {quoted, error: quoteError} = await resolveKnjTargetMessage(
      req, req.params.id, req.body?.quoted_message_id || null);
    if (quoteError) return res.status(400).json({error: quoteError});
    const origin = String(process.env.PUBLIC_APP_URL ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : '')).replace(/\/$/, '');
    if (!origin.startsWith('https://')) return res.status(503).json({error: 'PUBLIC_APP_URL HTTPS requerido para enviar multimedia por KNJ'});
    const caption = kind === 'sticker' || kind === 'ptt' ? '' : String(req.body?.caption || '').slice(0, 1000);
    const mediaBody = quotedMarkerLine(quoted) + (caption ? caption + '\n' : '') +
      '[CRM_MEDIA:' + kind + ':/api/conversations/' + req.params.id + '/media/' + m.id + ':' + m.filename + ']';
    const pending = await insertKnjproOutboundMessage(
      {conversationId: req.params.id, senderId: req.user.id,
       body: '⏳ Envío pendiente de confirmación\n' + mediaBody, origin: 'human'});
    await query("UPDATE crm_chat_media SET status='ready' WHERE id=$1 AND company_id=$2", [m.id, req.user.company_id]);
    await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [req.params.id]);
    let external;
    try {
      external = await sendKnjproMedia(req.user.company_id, number, {
        type: kind,
        media_url: origin + signedMediaPath('chat', m.id),
        caption: caption || undefined, filename: m.filename, mimetype: m.mime,
        ...(quoted ? {quoted_message_id: quoted.knj_id} : {})
      }, {pauseAi: true});
    } catch (e) {
      await query('UPDATE messages SET body=$2 WHERE id=$1',
        [pending.id, '❌ KNJ rechazó el archivo\n' + mediaBody]);
      return sendError(res, e,
        kind === 'sticker' ? 'stickers' : kind === 'ptt' ? 'notas de voz (ptt)'
        : quoted ? 'responder citando' : null);
    }
    const ai = await markKnjproAiPausedLocal(req.user.company_id, number, req.user.id);
    const updated = await query('UPDATE messages SET body=$2,external_id=$3 WHERE id=$1 RETURNING *',
      [pending.id, mediaBody, external]);
    res.status(201).json({...updated.rows[0], ai_paused: ai.paused, ai_remote_applied: ai.remote_applied});
  }));


  // Reaction / location / contact card (KNJ only). Reaction does not pause
  // the AI nor count as a human reply; location/contact are human messages
  // (pause_ai + takeover, same as text/media).
  app.post('/api/conversations/:id/knjpro-action', auth, wrap(async (req, res) => {
    if (!await requireKnjproProvider(req, res)) return;
    const kind = req.body?.kind;
    if (!['reaction', 'location', 'contact'].includes(kind)) {
      return res.status(400).json({error: 'Acción no admitida'});
    }
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const number = normalizeKnjproPhone(c.phone);
    if (!number) return res.status(400).json({error: 'Número de contacto inválido'});
    if (await optedOut(req, c.contact_id)) return res.status(409).json({error: 'El contacto rechazó recibir mensajes de WhatsApp'});
    const enc = v => encodeURIComponent(String(v ?? ''));
    let message, storedBody, feature;
    if (kind === 'reaction') {
      const emoji = req.body?.reaction;
      if (typeof emoji !== 'string' || emoji.length > 32) {
        return res.status(400).json({error: 'Reacción inválida'});
      }
      const {quoted: target, error: targetError} = await resolveKnjTargetMessage(
        req, req.params.id, req.body?.target_message_id || null);
      if (targetError || !target) return res.status(400).json({error: targetError || 'Falta el mensaje a reaccionar'});
      message = {to: number, type: 'reaction', reaction: emoji, target_message_id: target.knj_id};
      storedBody = '[CRM_REACTION:' + enc(emoji) + ':' + enc(target.knj_id) + ':own]';
      feature = 'reacciones';
    } else if (kind === 'location') {
      const latitude = Number(req.body?.latitude), longitude = Number(req.body?.longitude);
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
          !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        return res.status(400).json({error: 'Ubicación inválida: revisá latitud y longitud'});
      }
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const address = String(req.body?.address || '').trim().slice(0, 200);
      message = {to: number, type: 'location', pause_ai: true,
        location: {latitude, longitude, ...(name ? {name} : {}), ...(address ? {address} : {})}};
      storedBody = '[CRM_LOCATION:' + [latitude, longitude, name, address].map(enc).join(':') + ']';
      feature = 'ubicaciones';
    } else {
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const phone = normalizeKnjproPhone(req.body?.phone);
      if (!name || !phone) return res.status(400).json({error: 'Contacto inválido: nombre y teléfono WhatsApp válidos requeridos'});
      message = {to: number, type: 'contact', pause_ai: true, contact: {name, phone}};
      storedBody = '[CRM_CONTACT:' + enc(name) + ':' + enc(phone) + ']';
      feature = 'tarjetas de contacto';
    }
    let external;
    try { external = await sendKnjproMessage(req.user.company_id, message); }
    catch (e) { return sendError(res, e, feature); }
    const saved = await insertKnjproOutboundMessage(
      {conversationId: req.params.id, senderId: req.user.id, body: storedBody,
       externalId: external, origin: 'human'});
    await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [req.params.id]);
    if (kind !== 'reaction') {
      await markKnjproAiPausedLocal(req.user.company_id, number, req.user.id);
      const {markHumanReply} = await import('./human-takeover.js');
      await markHumanReply({companyId: req.user.company_id, conversationId: req.params.id, userId: req.user.id}, query);
    }
    res.status(201).json(saved);
  }));


  // Edit (own text, 15 min) / delete for everyone (own, 48 h) / forward to
  // another existing conversation / read / typing. KNJ only; windows are
  // checked here for a clear error and again by KNJ (stable codes above).
  app.post('/api/conversations/:id/knjpro-message-action', auth, wrap(async (req, res) => {
    if (!await requireKnjproProvider(req, res)) return;
    const action = req.body?.action;
    if (!['edit', 'delete', 'forward', 'read', 'typing'].includes(action)) {
      return res.status(400).json({error: 'Acción no admitida'});
    }
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const {quoted: target, error: targetError} = await resolveKnjTargetMessage(
      req, req.params.id, req.body?.message_id || null);
    if (targetError || !target) return res.status(400).json({error: targetError || 'Falta el mensaje'});
    const row = (await query(
      'SELECT id,body,direction,created_at FROM messages WHERE id=$1 AND conversation_id=$2',
      [req.body.message_id, req.params.id])).rows[0];
    const ageMs = Date.now() - new Date(row.created_at).getTime();
    let payload, feature;
    if (action === 'edit') {
      if (row.direction !== 'outbound') return res.status(400).json({error: 'Solo se pueden editar mensajes propios'});
      if (/\[CRM_MEDIA:|\[CRM_LOCATION:|\[CRM_CONTACT:|\[CRM_REACTION:/.test(row.body)) {
        return res.status(400).json({error: 'Solo se puede editar texto, no adjuntos ni tarjetas'});
      }
      if (ageMs > 15 * 60 * 1000) return res.status(409).json({error: KNJ_ACTION_ERRORS.edit_expired, code: 'edit_expired'});
      const text = String(req.body?.text || '').trim();
      if (!text || text.length > 4096) return res.status(400).json({error: 'Texto de edición inválido'});
      payload = {action, text: signHumanMessage(text, req.user.name)};
      feature = 'editar mensajes';
    } else if (action === 'delete') {
      if (row.direction !== 'outbound') return res.status(400).json({error: 'Solo se pueden eliminar para todos los mensajes propios'});
      if (ageMs > 48 * 3600 * 1000) return res.status(409).json({error: KNJ_ACTION_ERRORS.revoke_expired, code: 'revoke_expired'});
      payload = {action};
      feature = 'eliminar mensajes';
    } else if (action === 'forward') {
      if (/\[(CRM_LOCATION|CRM_CONTACT|CRM_REACTION):|\[CRM_MEDIA:(sticker|ptt):/.test(row.body)) {
        return res.status(400).json({error: KNJ_ACTION_ERRORS.forward_unavailable, code: 'forward_unavailable'});
      }
      const destId = req.body?.destination_conversation_id;
      if (!uuid(destId) || destId === req.params.id) {
        return res.status(400).json({error: 'Elegí otra conversación destino para reenviar'});
      }
      const destArgs = [destId, req.user.company_id,
        ...(req.user.role === 'agent' ? [req.user.id] : [])];
      const dest = await query(
        `SELECT c.id,c.contact_id,co.phone FROM conversations c
         JOIN contacts co ON co.id=c.contact_id AND co.company_id=c.company_id
         WHERE c.id=$1 AND c.company_id=$2 AND c.channel='whatsapp'` +
        (req.user.role === 'agent' ? ' AND c.assignee_id=$3' : ''), destArgs);
      if (!dest.rowCount) return res.sendStatus(404);
      const destNumber = normalizeKnjproPhone(dest.rows[0].phone);
      if (!destNumber) return res.status(400).json({error: KNJ_ACTION_ERRORS.invalid_destination, code: 'invalid_destination'});
      if (await optedOut(req, dest.rows[0].contact_id)) {
        return res.status(409).json({error: 'El contacto destino rechazó recibir mensajes de WhatsApp'});
      }
      // Human forward takes over the destination like any human send.
      payload = {action, to: destNumber, pause_ai: true};
      feature = 'reenviar mensajes';
      req.knjForwardDest = {id: destId, number: destNumber};
    } else if (action === 'read') {
      if (row.direction !== 'inbound') return res.status(400).json({error: 'Solo se marca leído un mensaje entrante'});
      payload = {action};
      feature = 'marcar leído';
    } else {
      payload = {action, state: req.body?.state || 'composing'};
      feature = 'escribiendo…';
    }
    let result;
    try { result = await sendKnjproMessageAction(req.user.company_id, target.knj_id, payload); }
    catch (e) { return sendError(res, e, feature); }
    if (action === 'edit') {
      const quotedLine = /^\[CRM_QUOTED:[^\]]*\]\n?/.exec(row.body || '')?.[0] || '';
      const body = quotedLine + payload.text + '\n[CRM_EDITED]';
      const updated = await query('UPDATE messages SET body=$2 WHERE id=$1 RETURNING *', [row.id, body]);
      return res.json(updated.rows[0]);
    }
    if (action === 'delete') {
      const updated = await query(
        "UPDATE messages SET body='[Mensaje eliminado]' WHERE id=$1 RETURNING *", [row.id]);
      return res.json(updated.rows[0]);
    }
    if (action === 'forward') {
      const forwardedId = result?.data?.forwarded_message_id || result?.data?.id || null;
      const cfg = await knjproCompanyConfig(req.user.company_id).catch(() => null);
      const saved = await insertKnjproOutboundMessage({
        conversationId: req.knjForwardDest.id, senderId: req.user.id,
        body: row.body.replace(/^\[CRM_QUOTED:[^\]]*\]\n?/, ''),
        externalId: forwardedId && cfg?.instance_id
          ? knjproExternalId(cfg.instance_id, forwardedId) : null,
        origin: 'human'});
      await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [req.knjForwardDest.id]);
      await markKnjproAiPausedLocal(req.user.company_id, req.knjForwardDest.number, req.user.id);
      const {markHumanReply} = await import('./human-takeover.js');
      await markHumanReply({companyId: req.user.company_id,
        conversationId: req.knjForwardDest.id, userId: req.user.id}, query);
      return res.status(201).json(saved);
    }
    return res.json({ok: true, action});
  }));

  // Per-conversation AI pause toggle (human takeover). Agents may toggle
  // their assigned conversations; managers/owners any.
  app.get('/api/conversations/:id/knjpro-ai', auth, wrap(async (req, res) => {
    if (!await requireKnjproProvider(req, res)) return;
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const number = normalizeKnjproPhone(c.phone);
    if (!number) return res.json({paused: null, remote_applied: false, provider: 'knjpro',
      error: 'No se identificó un número WhatsApp válido para este contacto'});
    const state = await getKnjproAiState(req.user.company_id, number);
    res.json({paused: state.paused, paused_until: state.paused_until || null,
      remote_applied: state.remote_applied === true, updated_at: state.updated_at || null,
      global_ai_enabled: state.global_ai_enabled ?? null,
      effective_ai_enabled: state.effective_ai_enabled ?? null,
      provider: 'knjpro', chat_provider: 'knjpro', method: 'conversation_ai'});
  }));
  app.put('/api/conversations/:id/knjpro-ai', auth, wrap(async (req, res) => {
    if (typeof req.body?.paused !== 'boolean') return res.sendStatus(400);
    if (!await requireKnjproProvider(req, res)) return;
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    const number = normalizeKnjproPhone(c.phone);
    if (!number) return res.status(409).json({error: 'No se pudo identificar un número WhatsApp válido. Revisá el teléfono del contacto.'});
    try {
      const state = await setKnjproAiPaused(req.user.company_id, number, req.body.paused, req.user.id);
      const {setAttentionMode} = await import('./human-takeover.js');
      await setAttentionMode(query, {companyId: req.user.company_id, conversationId: req.params.id, mode: state.paused ? 'human' : 'ai', userId: req.user.id});
      // Manual reactivation: global rule (attend pending, may transfer
      // >=65% to an active area, visible notice). KNJ already unpaused
      // above, so it is skipped in the all-provider unpause.
      let reactivation = null;
      if (req.body.paused === false && state.paused === false) {
        try {
          const {reactivateConversation} = await import('./ai-reactivation.js');
          reactivation = await reactivateConversation(
            {companyId: req.user.company_id, conversationId: req.params.id,
             user: req.user, trigger: 'manual', force: true},
            query, {skipKnjpro: true});
        } catch (e) {
          console.warn('[ai-reactivation] manual resume skipped:',
            e?.code || e?.message);
        }
      }
      const warnings = {
        knjpro_ai_pause_unsupported: 'KNJ todavía no expone la pausa por conversación; quedó registrada en el CRM y se aplicará cuando el endpoint esté disponible.',
        knjpro_ai_state_unverified: 'KNJ no confirmó el nuevo estado de la IA; verificá en unos segundos antes de asumir que cambió.',
        knjpro_ai_state_mismatch: 'KNJ no aplicó el cambio de IA para esta conversación; se muestra el estado real que devolvió KNJ.',
        knjpro_global_ai_disabled: 'La conversación quedó reactivada, pero la IA global del bot está apagada en KNJ: no va a responder hasta reactivarla en el panel KNJ.'
      };
      res.status(state.remote_applied ? 200 : 202).json({ok: true, paused: state.paused,
        remote_applied: state.remote_applied, code: state.code || null,
        global_ai_enabled: state.global_ai_enabled ?? null,
        effective_ai_enabled: state.effective_ai_enabled ?? null,
        provider: 'knjpro', chat_provider: 'knjpro', method: 'conversation_ai',
        ...(reactivation ? {reactivation} : {}),
        ...(state.code && warnings[state.code] ? {warning: warnings[state.code]} : {})});
    } catch (e) { return sendError(res, e); }
  }));

  // Refresh this conversation from KNJ history (bot replies, name, number)
  // when it is opened, in case a webhook was missed. Throttled server-side.
  app.post('/api/conversations/:id/knjpro-sync', auth, wrap(async (req, res) => {
    if (!await requireKnjproProvider(req, res)) return;
    const c = await conversationForUser(req);
    if (!c) return res.sendStatus(404);
    try {
      const result = await syncKnjproConversation(req.user.company_id, c.phone);
      res.json({ok: true, ...result});
    } catch (e) { return sendError(res, e); }
  }));
}

export {knjproInstanceState};
