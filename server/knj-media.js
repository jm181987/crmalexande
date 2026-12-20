// Received KNJ media playback in the CRM chat.
//
// KNJ webhooks carry media:{kind,mimetype,filename} with no URL: the bytes
// stay archived in KNJ. The chat renders a player for the pending marker
// ([CRM_MEDIA:<kind>:knj-pending:<name>], or the legacy '[Audio]' /
// '[Imagen]' / '[Video]' label stored before the marker existed) whose
// source is this endpoint. On first play the CRM downloads the attachment
// from KNJ with the company's own token, stores it in crm_chat_media and
// rewrites the message marker to the stored copy, so later plays are local
// and survive KNJ archive expiry. One upstream fetch per message, deduped
// in-flight; no polling, nothing fetched on list render (audio/video use
// preload="none" in the UI until the agent presses play; images load once).
//
// Visibility mirrors the chat: same company, agents only their assigned
// conversations. The stored copy is served by the existing authenticated
// /api/conversations/:id/media/:mediaId route with the same scoping.
import {createKnjproClient, normalizeKnjproPhone} from './knjpro.js';
import {
  knjproCompanyConfig, knjproMessagingReady, selectedWhatsappProvider,
  MEDIA_BY_MIME, mediaSignatureOk
} from './knjpro-messaging.js';
import {mediaRange} from './media-access.js';
export {mediaRange};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const KNJ_MEDIA_MAX_BYTES = 32 * 1024 * 1024;
const LEGACY_LABELS = {'[Audio]': 'ptt', '[Imagen]': 'image', '[Video]': 'video',
  '[Documento]': 'document', '[Sticker]': 'sticker'};

// What kind of pending media a stored message body represents, or null.
export function pendingKnjMedia(body) {
  const text = String(body || '');
  const marker = /\[CRM_MEDIA:(image|video|audio|document|sticker|ptt):knj-pending:([^\]]*)\]/
    .exec(text);
  if (marker) return {kind: marker[1], filename: marker[2] || null, marker: marker[0]};
  const legacy = LEGACY_LABELS[text.trim()];
  if (legacy) return {kind: legacy, filename: null, marker: null};
  return null;
}

export const storedMediaMarker = (kind, conversationId, mediaId, filename) =>
  '[CRM_MEDIA:' + kind + ':/api/conversations/' + conversationId + '/media/' +
  mediaId + ':' + String(filename || 'archivo').replace(/[\[\]\r\n]/g, '').slice(0, 160) + ']';

const inFlight = new Map();

// Default upstream fetch: KNJ only, only when it is the selected provider
// and fully configured for this company. Returns {content,mime,filename}
// or null when KNJ has no archived attachment for the message.
export async function fetchKnjAttachment(companyId, {instanceId, phone, lid, messageId} = {}, deps = {}) {
  const provider = deps.provider ?? await selectedWhatsappProvider(companyId).catch(() => 'evolution');
  if (provider !== 'knjpro') return null;
  const cfg = deps.config ?? await knjproCompanyConfig(companyId).catch(() => null);
  if (!knjproMessagingReady(cfg)) return null;
  // Only the instance saved for this company, never one from the request.
  if (String(cfg.instance_id) !== String(instanceId)) return null;
  const client = deps.client || createKnjproClient({token: cfg.token});
  const candidates = [];
  const digits = normalizeKnjproPhone(phone || '');
  if (digits) candidates.push(digits);
  if (/^\d{5,20}@lid$/.test(String(lid || ''))) candidates.push(String(lid));
  for (const contact of candidates) {
    try {
      const file = await client.attachment(cfg.instance_id, contact, messageId);
      if (file?.content?.length) return file;
    } catch (error) {
      if (error?.status !== 404) throw error;
    }
  }
  return null;
}

// Resolve one pending-media message to playable bytes, storing the copy.
// Returns {status:200,content,mime,filename} or {status:404}.
export async function resolveKnjMessageMedia(
  {user, conversationId, messageId, queryFn, fetchAttachment}) {
  if (!user?.company_id || !UUID.test(String(conversationId || '')) ||
      !UUID.test(String(messageId || ''))) return {status: 404};
  const isAgent = user.role === 'agent';
  const r = await queryFn(
    'SELECT m.id,m.body,m.external_id,c.id AS conversation_id,co.phone,' +
    "co.custom_fields->>'whatsapp_lid' AS lid " +
    'FROM messages m JOIN conversations c ON c.id=m.conversation_id ' +
    'JOIN contacts co ON co.id=c.contact_id AND co.company_id=c.company_id ' +
    'WHERE m.id=$1 AND m.conversation_id=$2 AND c.company_id=$3' +
    (isAgent ? ' AND c.assignee_id=$4' : ''),
    isAgent ? [messageId, conversationId, user.company_id, user.id]
      : [messageId, conversationId, user.company_id]);
  const row = r.rows[0];
  if (!row) return {status: 404};
  const pending = pendingKnjMedia(row.body);
  const external = /^knjpro:(\d+):(.+)$/.exec(String(row.external_id || ''));
  if (!pending || !external) return {status: 404};

  let work = inFlight.get(messageId);
  if (!work) {
    work = (async () => {
      const file = await fetchAttachment(user.company_id, {
        instanceId: external[1], phone: row.phone, lid: row.lid,
        messageId: external[2]
      }).catch(() => null);
      if (!file?.content?.length || file.content.length > KNJ_MEDIA_MAX_BYTES) return null;
      const mime = String(file.mime || '').split(';')[0].trim().toLowerCase();
      const kind = MEDIA_BY_MIME[mime];
      if (!kind || !mediaSignatureOk(mime, file.content)) return null;
      const filename = String(file.filename || pending.filename || 'archivo')
        .replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120) || 'archivo';
      const stored = await queryFn(
        "INSERT INTO crm_chat_media(company_id,conversation_id,mime,filename,content,status,size_bytes) " +
        "VALUES($1,$2,$3,$4,$5,'ready',$6) RETURNING id",
        [user.company_id, conversationId, mime, filename, file.content,
         file.content.length]);
      const marker = storedMediaMarker(
        pending.kind === 'ptt' ? 'ptt' : kind, conversationId,
        stored.rows[0].id, filename);
      const body = pending.marker
        ? String(row.body).replace(pending.marker, marker)
        : marker;
      await queryFn('UPDATE messages SET body=$2 WHERE id=$1 AND conversation_id=$3',
        [messageId, body, conversationId]).catch(() => {});
      return {content: file.content, mime, filename};
    })();
    inFlight.set(messageId, work);
    work.finally(() => { if (inFlight.get(messageId) === work) inFlight.delete(messageId); });
  }
  const file = await work;
  if (!file) return {status: 404};
  return {status: 200, ...file};
}

export function registerKnjMedia(app, {auth, query, asyncRoute, fetchAttachment} = {}) {
  const upstream = fetchAttachment ||
    ((companyId, target) => fetchKnjAttachment(companyId, target));
  app.get('/api/conversations/:id/messages/:messageId/knj-media', auth,
    asyncRoute(async (req, res) => {
      const result = await resolveKnjMessageMedia({
        user: req.user, conversationId: req.params.id,
        messageId: req.params.messageId, queryFn: query, fetchAttachment: upstream
      });
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'private, no-store');
      if (result.status !== 200) return res.sendStatus(404);
      const length = result.content.length;
      const range = mediaRange(req.headers.range, length);
      if (range === false) {
        res.setHeader('Content-Range', 'bytes */' + length);
        return res.sendStatus(416);
      }
      const payload = range ? result.content.subarray(range.start, range.end + 1)
        : result.content;
      res.setHeader('Content-Type', result.mime);
      res.setHeader('Content-Disposition',
        'inline; filename="' + result.filename.replace(/[^a-zA-Z0-9._-]/g, '_') + '"');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', payload.length);
      if (range) {
        res.setHeader('Content-Range',
          'bytes ' + range.start + '-' + range.end + '/' + length);
        res.status(206);
      }
      return res.end(req.method === 'HEAD' ? undefined : payload);
    }));
}
