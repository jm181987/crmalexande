// WhatsApp profile photos for Conversaciones avatars.
//
// Source: KNJ BOT CLOUD only (Baileys profilePictureUrl behind its
// management API, scope messages:read). BuilderBot/Evolution payloads the
// CRM ingests carry no profile photo, so those companies keep initials.
//
// Anti request-excess (hard requirement): the photo bytes are cached on
// the contact row (contacts.custom_fields.whatsapp_avatar, scoped by
// company_id + contact) for 7 days; "no photo / hidden by privacy" is
// negative-cached for 24 h and provider-unavailable for 1 h. The browser
// also caches the CRM endpoint for a day. A list render or a poll tick
// therefore never calls KNJ: at most one upstream fetch per contact per
// TTL window, deduped in-flight per company+contact. KNJ additionally
// caches per session+contact and bounds its lookup queue.
//
// Visibility mirrors the chat itself: same company, and agents only for
// conversations assigned to them (owner/manager/global-admin support see
// the company's chats). The photo never crosses companies.
import {createHash} from 'node:crypto';
import {createKnjproClient, normalizeKnjproPhone} from './knjpro.js';
import {
  knjproCompanyConfig, knjproMessagingReady, selectedWhatsappProvider
} from './knjpro-messaging.js';

export const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const AVATAR_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
export const AVATAR_UNAVAILABLE_TTL_MS = 60 * 60 * 1000;
export const AVATAR_MAX_BYTES = 256 * 1024;
const MIMES = ['image/jpeg', 'image/png', 'image/webp'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function avatarCacheEntry(customFields) {
  const entry = customFields?.whatsapp_avatar;
  if (!entry || typeof entry !== 'object') return null;
  const fetchedAt = Date.parse(entry.fetched_at || '');
  if (!Number.isFinite(fetchedAt)) return null;
  if (entry.none === true) {
    const ttl = Number(entry.ttl_ms) > 0 ? Number(entry.ttl_ms) : AVATAR_NEGATIVE_TTL_MS;
    return {none: true, fetchedAt, ttl};
  }
  if (!MIMES.includes(entry.mime) || typeof entry.data !== 'string' || !entry.data) return null;
  // base64 expands ~4/3; reject anything that cannot be a preview photo.
  if (entry.data.length > Math.ceil(AVATAR_MAX_BYTES * 4 / 3) + 8) return null;
  return {mime: entry.mime, data: entry.data, fetchedAt, ttl: AVATAR_TTL_MS};
}

export const avatarCacheFresh = (entry, now = Date.now()) =>
  Boolean(entry) && now - entry.fetchedAt < entry.ttl && entry.fetchedAt <= now + 60_000;

const inFlight = new Map();

// Default upstream fetch: KNJ only, only when it is the selected provider
// and fully configured for this company. Returns {content,mime},
// {none:true} for a definitive no-photo, or {unavailable:true} when the
// provider cannot answer right now (short negative cache).
export async function fetchKnjProfilePhoto(companyId, {phone, lid} = {}, deps = {}) {
  const provider = deps.provider ?? await selectedWhatsappProvider(companyId).catch(() => 'evolution');
  if (provider !== 'knjpro') return {unavailable: true};
  const cfg = deps.config ?? await knjproCompanyConfig(companyId).catch(() => null);
  if (!knjproMessagingReady(cfg)) return {unavailable: true};
  const client = deps.client || createKnjproClient({token: cfg.token});
  const candidates = [];
  const digits = normalizeKnjproPhone(phone || '');
  if (digits) candidates.push(digits);
  if (/^\d{5,20}@lid$/.test(String(lid || ''))) candidates.push(String(lid));
  if (!candidates.length) return {none: true};
  let unavailable = false;
  for (const contact of candidates) {
    try {
      const photo = await client.profilePhoto(cfg.instance_id, contact);
      if (photo?.content?.length && photo.content.length <= AVATAR_MAX_BYTES &&
          MIMES.includes(photo.mime)) return photo;
      unavailable = true;
    } catch (error) {
      // 404 = no photo / hidden / unknown contact: definitive for this
      // candidate; try the LID form before giving up.
      if (error?.status !== 404) unavailable = true;
    }
  }
  return unavailable ? {unavailable: true} : {none: true};
}

// Resolve one avatar with visibility + cache. queryFn is the CRM query
// helper; fetchPhoto(companyId,{phone,lid}) is injectable for tests.
// Returns {status:200,content,mime,etag} or {status:404,maxAgeSeconds}.
export async function resolveConversationAvatar({user, conversationId, queryFn, fetchPhoto, now = Date.now()}) {
  if (!user?.company_id || !UUID.test(String(conversationId || ''))) {
    return {status: 404, maxAgeSeconds: 0};
  }
  const isAgent = user.role === 'agent';
  const r = await queryFn(
    'SELECT v.channel,c.id AS contact_id,c.phone,c.custom_fields,' +
    "c.custom_fields->>'whatsapp_lid' AS lid " +
    'FROM conversations v JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id ' +
    'WHERE v.id=$1 AND v.company_id=$2' + (isAgent ? ' AND v.assignee_id=$3' : ''),
    isAgent ? [conversationId, user.company_id, user.id] : [conversationId, user.company_id]);
  const row = r.rows[0];
  if (!row) return {status: 404, maxAgeSeconds: 0};
  const cached = avatarCacheEntry(row.custom_fields);
  if (avatarCacheFresh(cached, now)) {
    if (cached.none) return {status: 404, maxAgeSeconds: 3600};
    const content = Buffer.from(cached.data, 'base64');
    return {status: 200, content, mime: cached.mime, etag: avatarEtag(content)};
  }
  if (row.channel !== 'whatsapp') return {status: 404, maxAgeSeconds: 3600};
  const key = user.company_id + ':' + row.contact_id;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const photo = await fetchPhoto(user.company_id, {phone: row.phone, lid: row.lid})
        .catch(() => ({unavailable: true}));
      const entry = photo?.content
        ? {mime: photo.mime, data: Buffer.from(photo.content).toString('base64'),
           fetched_at: new Date(now).toISOString()}
        : {none: true,
           ttl_ms: photo?.unavailable ? AVATAR_UNAVAILABLE_TTL_MS : AVATAR_NEGATIVE_TTL_MS,
           fetched_at: new Date(now).toISOString()};
      await queryFn(
        "UPDATE contacts SET custom_fields=coalesce(custom_fields,'{}'::jsonb) || " +
        "jsonb_build_object('whatsapp_avatar',$3::jsonb) WHERE id=$1 AND company_id=$2",
        [row.contact_id, user.company_id, JSON.stringify(entry)]).catch(() => {});
      return entry;
    })();
    inFlight.set(key, pending);
    pending.finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); });
  }
  const entry = avatarCacheEntry({whatsapp_avatar: await pending});
  if (!entry || entry.none) return {status: 404, maxAgeSeconds: 3600};
  const content = Buffer.from(entry.data, 'base64');
  return {status: 200, content, mime: entry.mime, etag: avatarEtag(content)};
}

export const avatarEtag = content =>
  '"' + createHash('sha256').update(content).digest('hex').slice(0, 32) + '"';

export function registerConversationAvatar(app, {auth, query, asyncRoute, fetchPhoto} = {}) {
  const upstream = fetchPhoto || ((companyId, contact) => fetchKnjProfilePhoto(companyId, contact));
  app.get('/api/conversations/:id/avatar', auth, asyncRoute(async (req, res) => {
    const result = await resolveConversationAvatar({
      user: req.user, conversationId: req.params.id, queryFn: query, fetchPhoto: upstream
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (result.status !== 200) {
      res.setHeader('Cache-Control',
        'private, max-age=' + Math.max(0, result.maxAgeSeconds || 0));
      return res.sendStatus(404);
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('ETag', result.etag);
    if (req.headers['if-none-match'] === result.etag) return res.sendStatus(304);
    res.setHeader('Content-Type', result.mime);
    res.setHeader('Content-Length', result.content.length);
    res.setHeader('Content-Disposition', 'inline');
    return res.end(result.content);
  }));
}
