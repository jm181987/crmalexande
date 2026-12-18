import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {query} from './db.js';
import {createKnjproClient, verifyKnjproSignature, normalizeKnjproWebhook} from './knjpro.js';
export {verifyKnjproSignature, normalizeKnjproWebhook};

// KNJ BOT CLOUD as an optional WhatsApp messaging provider.
// Disabled unless KNJPRO_ENABLED=true AND the company has a complete config
// (enabled + instance_id + token) in crm_knjpro_settings. Evolution stays the
// default provider; nothing here runs on import.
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
    webhook_secret: c.webhook_secret_encrypted ? decryptKnjproValue(c.webhook_secret_encrypted) : null
  };
}

export async function knjproCompanyConfig(companyId) {
  try {
    const r = await query(
      'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted FROM public.crm_knjpro_settings WHERE company_id=$1',
      [companyId]);
    if (r.rowCount) return rowConfig(r.rows[0]);
  } catch (e) {
    if (e?.code === '42703') {
      // Messaging columns not applied yet (scripts/knjpro-messaging.sql):
      // fall back to the admin-only columns so existing config keeps working.
      const r = await query(
        'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled FROM public.crm_knjpro_settings WHERE company_id=$1',
        [companyId]).catch(err => { if (err?.code === '42P01') return {rowCount: 0, rows: []}; throw err; });
      if (r.rowCount) return rowConfig(r.rows[0]);
    } else if (e?.code !== '42P01') throw e;
  }
  if (process.env.KNJPRO_CRM_COMPANY_ID && String(companyId) === process.env.KNJPRO_CRM_COMPANY_ID) {
    return {
      source: 'env', enabled: true,
      knj_company_id: process.env.KNJPRO_COMPANY_ID || null,
      bot_id: process.env.KNJPRO_BOT_ID || null,
      instance_id: process.env.KNJPRO_INSTANCE_ID || null,
      token: process.env.KNJPRO_API_TOKEN || null,
      webhook_url: process.env.KNJPRO_WEBHOOK_URL || null,
      webhook_secret: process.env.KNJPRO_WEBHOOK_SECRET || null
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

// Send one text message through KNJ. Returns the CRM external_id to store.
// Throws coded errors (knjpro_not_configured / knjpro_http_<status>) so batch
// workers can record a stable error_code without leaking provider bodies.
export async function sendKnjproText(companyId, phone, text) {
  const cfg = await knjproCompanyConfig(companyId);
  if (!knjproMessagingReady(cfg)) throw Object.assign(new Error('knjpro_not_configured'), {status: 503});
  const number = String(phone || '').replace(/^\+/, '');
  if (!/^\d{8,15}$/.test(number)) throw new Error('invalid_phone');
  let result;
  try {
    result = await createKnjproClient({token: cfg.token}).sendMessage(cfg.instance_id, {to: number, type: 'text', text});
  } catch (e) {
    if (e?.status) throw Object.assign(new Error('knjpro_http_' + e.status), {status: 502});
    throw e;
  }
  const messageId = result?.data?.id;
  return messageId === undefined || messageId === null ? null : knjproExternalId(cfg.instance_id, messageId);
}

// --- Inbound webhook -------------------------------------------------------

async function configByInstance(instanceId) {
  try {
    const r = await query(
      'SELECT company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted FROM public.crm_knjpro_settings WHERE instance_id=$1 AND enabled=true',
      [instanceId]);
    if (r.rowCount) return {company_id: r.rows[0].company_id, ...rowConfig(r.rows[0])};
  } catch (e) {
    if (!missingTableOrColumn(e)) throw e;
    return null; // messaging SQL not applied: no secret to verify against
  }
  if (process.env.KNJPRO_CRM_COMPANY_ID && process.env.KNJPRO_INSTANCE_ID === String(instanceId)) {
    const cfg = await knjproCompanyConfig(process.env.KNJPRO_CRM_COMPANY_ID);
    if (cfg) return {company_id: process.env.KNJPRO_CRM_COMPANY_ID, ...cfg};
  }
  return null;
}

async function storeInboundMessage(companyId, event) {
  const external = knjproExternalId(event.instance_id, event.message_id);
  const existing = await query('SELECT id FROM messages WHERE external_id=$1', [external]);
  if (existing.rowCount) return false; // idempotent by message.id
  let contact = await query('SELECT id FROM contacts WHERE company_id=$1 AND phone=$2 LIMIT 1', [companyId, event.phone]);
  if (!contact.rowCount) {
    contact = await query("INSERT INTO contacts(company_id,name,phone,source) VALUES($1,$2,$3,'whatsapp') RETURNING id",
      [companyId, event.name, event.phone]);
  }
  let conversation = await query(
    "SELECT id FROM conversations WHERE company_id=$1 AND channel='whatsapp' AND (external_id=$2 OR contact_id=$3) LIMIT 1",
    [companyId, event.phone, contact.rows[0].id]);
  if (!conversation.rowCount) {
    conversation = await query(
      "INSERT INTO conversations(company_id,contact_id,channel,external_id) VALUES($1,$2,'whatsapp',$3) RETURNING id",
      [companyId, contact.rows[0].id, event.phone]);
  }
  const saved = await query(
    'INSERT INTO messages(conversation_id,direction,body,external_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
    [conversation.rows[0].id, event.direction, event.body, external]);
  if (saved.rowCount) {
    if (event.direction === 'inbound') {
      await query('UPDATE conversations SET unread_count=COALESCE(unread_count,0)+1,updated_at=now() WHERE id=$1', [conversation.rows[0].id]);
    } else {
      await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [conversation.rows[0].id]);
    }
  }
  return Boolean(saved.rowCount);
}

async function storeStatusUpdate(event) {
  if (!event.status) return false;
  try {
    const r = await query('UPDATE messages SET delivery_status=$2 WHERE external_id=$1 RETURNING id',
      [knjproExternalId(event.instance_id, event.message_id), event.status]);
    return Boolean(r.rowCount);
  } catch (e) {
    if (e?.code === '42703') return false; // delivery_status column not applied yet
    throw e;
  }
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
      const instanceId = String(payload?.instance_id ?? '');
      const cfg = NUM.test(instanceId) ? await configByInstance(instanceId) : null;
      if (!cfg || !cfg.webhook_secret ||
          !verifyKnjproSignature(cfg.webhook_secret, rawBody, req.headers['x-knj-signature'])) {
        return res.sendStatus(401); // invalid signature: store nothing
      }
      if (payload.company_id !== undefined && payload.company_id !== null && cfg.knj_company_id &&
          String(payload.company_id) !== String(cfg.knj_company_id)) return res.sendStatus(401);
      const event = normalizeKnjproWebhook(payload);
      if (!event) return res.status(202).json({received: true, synced: false});
      if (event.event === 'message.status') {
        const updated = await storeStatusUpdate(event);
        return res.status(202).json({received: true, updated});
      }
      const synced = await storeInboundMessage(cfg.company_id, event);
      return res.status(202).json({received: true, synced});
    } catch (e) {
      console.error('[KNJ webhook] failed', {code: e?.code, message: String(e?.message || e).slice(0, 140)});
      return res.sendStatus(500);
    }
  });
}

// Conversation send, mirroring builderbot-send/evolution-send.
export function registerKnjproSend(app, auth) {
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  app.post('/api/conversations/:id/knjpro-send', auth, wrap(async (req, res) => {
    if ((await selectedWhatsappProvider(req.user.company_id)) !== 'knjpro') {
      return res.status(409).json({error: 'KNJ BOT CLOUD no es el proveedor activo'});
    }
    const body = req.body?.body;
    if (typeof body !== 'string' || !body.trim() || body.length > 4096) return res.status(400).json({error: 'Mensaje inválido'});
    const args = [req.params.id, req.user.company_id, ...(req.user.role === 'agent' ? [req.user.id] : [])];
    const c = await query(
      "SELECT c.id,co.phone FROM conversations c JOIN contacts co ON co.id=c.contact_id AND co.company_id=c.company_id WHERE c.id=$1 AND c.company_id=$2 AND c.channel='whatsapp'" +
      (req.user.role === 'agent' ? ' AND c.assignee_id=$3' : ''), args);
    if (!c.rowCount) return res.sendStatus(404);
    const number = String(c.rows[0].phone || '').replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(number)) return res.status(400).json({error: 'Número de contacto inválido'});
    const consent = await query(
      "SELECT opted_in FROM crm_contact_consents WHERE company_id=$1 AND contact_id=(SELECT contact_id FROM conversations WHERE id=$2 AND company_id=$1) AND channel='whatsapp'",
      [req.user.company_id, req.params.id]);
    if (consent.rows[0]?.opted_in === false) return res.status(409).json({error: 'El contacto rechazó recibir mensajes de WhatsApp'});
    let external;
    try {
      external = await sendKnjproText(req.user.company_id, number, body.trim());
    } catch (e) {
      if (e?.status === 503) return res.status(503).json({error: 'KNJ BOT CLOUD no está configurado para esta empresa'});
      return res.status(502).json({error: 'KNJ BOT CLOUD rechazó el mensaje'});
    }
    const saved = await query(
      "INSERT INTO messages(conversation_id,sender_id,direction,body,external_id) VALUES($1,$2,'outbound',$3,$4) ON CONFLICT DO NOTHING RETURNING *",
      [req.params.id, req.user.id, body.trim(), external]);
    await query('UPDATE conversations SET updated_at=now() WHERE id=$1', [req.params.id]);
    res.status(201).json(saved.rows[0] || {sent: true, external_id: external});
  }));
}
