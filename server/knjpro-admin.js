import {query} from './db.js';
import {createKnjproClient, validateSettingsPatch, validateConfig, validateWebhookConfig, filterKnjproInstances, knjproInstanceState, fetchKnjproOptions} from './knjpro.js';
import {
  knjproCompanyConfig, knjproMessagingReady, knjproWebhookReady,
  encryptKnjproValue as encryptToken, syncKnjproHistory
} from './knjpro-messaging.js';

// Optional KNJ BOT CLOUD provider (admin + messaging). Disabled by default
// (KNJPRO_ENABLED=true required). Per-company config in crm_knjpro_settings
// (scripts/knjpro.sql + scripts/knjpro-messaging.sql, applied manually);
// env pilot fallback for one company. Token and webhook secret only in the
// backend, AES-256-GCM encrypted at rest, never returned.
const NUM = /^[1-9][0-9]{0,17}$/;
export {encryptToken};

export const knjproServerEnabled = () => process.env.KNJPRO_ENABLED === 'true';

export function registerKnjproAdmin(app, auth) {
  const root = '/api/knjpro';
  // Owner-only for everything. The config routes stay reachable even when
  // KNJPRO_ENABLED is off so the owner can see/fill the form and learn that
  // the server flag is missing, instead of the panel silently hiding it.
  function ownerGuard(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (req.user?.role !== 'owner' || req.user?.support_mode) return res.status(403).json({error: 'Forbidden', code: 'forbidden'});
    next();
  }
  function guard(req, res, next) {
    ownerGuard(req, res, () => {
      if (!knjproServerEnabled()) return res.status(404).json({error: 'KNJPRO_ENABLED no está activo en el servidor', code: 'knjpro_disabled'});
      next();
    });
  }
  const route = (method, path, handler, middleware = guard) => app[method](root + path, auth, middleware, async (req, res) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof TypeError) return res.status(400).json({error: err.message});
      if (err.status === 429 || err.code === 'knjpro_rate_limited') {
        if (err.retryAfter) res.setHeader('Retry-After', String(Math.ceil(err.retryAfter)));
        return res.status(429).json({error: 'Demasiadas solicitudes seguidas a KNJ. Esperá unos segundos y reintentá.',
          code: 'RATE_LIMITED', retry_after: err.retryAfter ?? null});
      }
      res.status(err.status || 502).json({error: err.status ? err.message : 'KNJ request failed'});
    }
  });
  async function configured(req, res) {
    const cfg = await knjproCompanyConfig(req.user.company_id);
    if (!cfg || !cfg.enabled) { res.status(404).json({error: 'KNJ no está habilitado para esta empresa', code: 'knjpro_company_disabled'}); return null; }
    if (!cfg.token || !NUM.test(cfg.instance_id || '')) { res.status(503).json({error: 'KNJ sin configurar: falta instancia o token', code: 'knjpro_not_configured'}); return null; }
    return {...cfg, client: createKnjproClient({token: cfg.token})};
  }
  route('get', '/config', async (req, res) => {
    const cfg = await knjproCompanyConfig(req.user.company_id).catch(() => null);
    // Distinguish "table not applied yet" from "simply not configured".
    let dbStatus = 'ok';
    try { await query('SELECT webhook_url FROM public.crm_knjpro_settings LIMIT 0'); }
    catch (e) { dbStatus = e?.code === '42P01' ? 'missing_table' : e?.code === '42703' ? 'missing_columns' : 'error'; }
    res.json({
      server_enabled: knjproServerEnabled(), db_status: dbStatus,
      enabled: !!cfg?.enabled, configured: !!cfg?.token, source: cfg?.source || null,
      knj_company_id: cfg?.knj_company_id || null, bot_id: cfg?.bot_id || null,
      instance_id: cfg?.instance_id || null,
      messaging: knjproMessagingReady(cfg),
      webhook_configured: !!cfg?.webhook_secret, webhook_ready: knjproWebhookReady(cfg),
      webhook_url: cfg?.webhook_url || null, commercial_phone: cfg?.commercial_phone || null,
      webhook_endpoint: '/api/webhooks/knjpro'
    });
  }, ownerGuard);
  route('put', '/config', async (req, res) => {
    const v = validateConfig(req.body);
    let existing;
    try {
      existing = await query(
        'SELECT api_token_encrypted,webhook_secret_encrypted,webhook_url FROM public.crm_knjpro_settings WHERE company_id=$1',
        [req.user.company_id]);
    } catch (e) {
      if (e?.code === '42703') throw Object.assign(new Error('Run scripts/knjpro-messaging.sql first'), {status: 503});
      if (e?.code === '42P01') throw Object.assign(new Error('Run scripts/knjpro.sql first'), {status: 503});
      throw e;
    }
    const encrypted = v.api_token ? encryptToken(v.api_token) : existing.rows[0]?.api_token_encrypted || null;
    if (v.enabled && !encrypted) throw new TypeError('Token required to enable KNJ');
    const webhookSecret = v.webhook_secret ? encryptToken(v.webhook_secret) : existing.rows[0]?.webhook_secret_encrypted || null;
    const webhookUrl = v.webhook_url !== undefined ? v.webhook_url : existing.rows[0]?.webhook_url || null;
    const commercialPhone = v.commercial_phone !== undefined ? v.commercial_phone : null;
    try {
      await query(
        `INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,
           instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,
           webhook_url=EXCLUDED.webhook_url,webhook_secret_encrypted=EXCLUDED.webhook_secret_encrypted,
           commercial_phone=COALESCE(EXCLUDED.commercial_phone,public.crm_knjpro_settings.commercial_phone),updated_at=now()`,
        [req.user.company_id, v.knj_company_id, v.bot_id, v.instance_id, encrypted, v.enabled, webhookUrl, webhookSecret, commercialPhone]);
    } catch (e) {
      if (e?.code !== '42703') throw e; // scripts/knjpro-parity.sql not applied yet
      await query(
        `INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,
           instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,
           webhook_url=EXCLUDED.webhook_url,webhook_secret_encrypted=EXCLUDED.webhook_secret_encrypted,updated_at=now()`,
        [req.user.company_id, v.knj_company_id, v.bot_id, v.instance_id, encrypted, v.enabled, webhookUrl, webhookSecret]);
    }
    res.json({saved: true, server_enabled: knjproServerEnabled(), enabled: v.enabled, configured: !!encrypted, webhook_configured: !!webhookSecret});
  }, ownerGuard);
  // Discover the real instance ID with the saved token: the KNJ UI does not
  // expose it, and hand-typing it (e.g. the company ID) breaks status/webhook.
  route('get', '/instances', async (req, res) => {
    const cfg = await knjproCompanyConfig(req.user.company_id);
    if (!cfg?.token) return res.status(503).json({error: 'KNJ sin configurar: guardá primero el token para detectar la instancia', code: 'knjpro_not_configured'});
    const companyId = req.query?.knj_company_id || cfg.knj_company_id || null;
    const botId = req.query?.bot_id || cfg.bot_id || null;
    const client = createKnjproClient({token: cfg.token});
    const rows = [];
    let after;
    for (let page = 0; page < 5; page++) {
      const result = await client.instances({companyId: companyId || undefined, limit: 100, after});
      rows.push(...(Array.isArray(result?.data) ? result.data : []));
      after = result?.pagination?.next_after;
      if (!after) break;
    }
    const instances = filterKnjproInstances(rows, {companyId, botId});
    res.json({data: instances, current_instance_id: cfg.instance_id || null,
      matches_current: instances.some(i => i.id === String(cfg.instance_id || ''))});
  });

  // Selectors for empresa/bot/instancia: what the saved token can see, so
  // the owner picks instead of hand-typing IDs. Cached per CRM company for
  // 60 s (the panel loads it once on open; Actualizar passes refresh=1), so
  // opening Configuración never becomes a request burst against KNJ.
  const optionsCache = new Map();
  route('get', '/options', async (req, res) => {
    const cfg = await knjproCompanyConfig(req.user.company_id);
    if (!cfg?.token) return res.status(503).json({error: 'KNJ sin configurar: guardá primero el token para ver las opciones', code: 'knjpro_not_configured'});
    const key = String(req.user.company_id);
    const hit = optionsCache.get(key);
    if (hit && req.query?.refresh !== '1' && Date.now() - hit.at < 60000 && hit.token === cfg.token) {
      return res.json({...hit.data, cached: true});
    }
    const data = await fetchKnjproOptions(createKnjproClient({token: cfg.token}));
    const payload = {...data, current: {knj_company_id: cfg.knj_company_id || null,
      bot_id: cfg.bot_id || null, instance_id: cfg.instance_id || null}};
    optionsCache.set(key, {at: Date.now(), token: cfg.token, data: payload});
    res.json({...payload, cached: false});
  });
  route('get', '/status', async (req, res) => { const c = await configured(req, res); if (c) { const remote = await c.client.instance(c.instance_id); res.json({data: knjproInstanceState(remote)}); } });
  route('get', '/qr', async (req, res) => { const c = await configured(req, res); if (c) res.type('png').send(Buffer.from(await c.client.qr(c.instance_id, 'png'))); });
  route('get', '/settings', async (req, res) => {
    const c = await configured(req, res); if (!c) return;
    if (!NUM.test(c.bot_id || '')) return res.status(503).json({error: 'KNJ sin configurar: falta el ID del bot', code: 'knjpro_not_configured'});
    res.json(await c.client.settings(c.bot_id));
  });
  route('patch', '/settings', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const patch = validateSettingsPatch(req.body.settings);
    const c = await configured(req, res); if (!c) return;
    if (!NUM.test(c.bot_id || '')) return res.status(503).json({error: 'KNJ sin configurar: falta el ID del bot', code: 'knjpro_not_configured'});
    res.json(await c.client.updateSettings(c.bot_id, patch));
  });
  route('post', '/actions', async (req, res) => {
    const c = await configured(req, res); if (!c) return;
    res.json(await c.client.action(c.instance_id, req.body?.action, req.body?.confirm === true));
  });
  // Messaging: webhook registration on the KNJ instance. The secret is stored
  // encrypted locally (to verify inbound signatures) and sent to KNJ; it is
  // never returned by either side.
  route('get', '/webhook', async (req, res) => {
    const c = await configured(req, res); if (!c) return;
    const remote = await c.client.getWebhook(c.instance_id).catch(e => {
      if (e?.status === 404) return {data: null};
      throw e;
    });
    res.json({data: remote?.data ?? null, webhook_configured: !!c.webhook_secret, webhook_url: c.webhook_url || null});
  });
  route('put', '/webhook', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const webhook = validateWebhookConfig(req.body);
    const c = await configured(req, res); if (!c) return;
    let remote, eventsRegistered = webhook.events;
    try {
      remote = await c.client.setWebhook(c.instance_id, webhook);
    } catch (e) {
      // Older KNJ deployments reject the message.sent event; register what
      // they support and say so, instead of leaving no webhook at all. Bot
      // replies then arrive via history sync until KNJ is updated.
      if (![400, 422].includes(e?.status) || !webhook.events.includes('message.sent')) throw e;
      eventsRegistered = webhook.events.filter(ev => ev !== 'message.sent');
      remote = await c.client.setWebhook(c.instance_id, {...webhook, events: eventsRegistered});
    }
    await query(
      'UPDATE public.crm_knjpro_settings SET webhook_url=$2,webhook_secret_encrypted=$3,updated_at=now() WHERE company_id=$1',
      [req.user.company_id, webhook.url, encryptToken(webhook.secret)]).catch(e => {
        if (e?.code === '42703' || e?.code === '42P01') throw Object.assign(new Error('Run scripts/knjpro-messaging.sql first'), {status: 503});
        throw e;
      });
    res.json({saved: true, data: remote?.data ?? null, webhook_configured: true, webhook_url: webhook.url, events_registered: eventsRegistered, message_sent_supported: eventsRegistered.includes('message.sent')});
  });
  route('delete', '/webhook', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const c = await configured(req, res); if (!c) return;
    await c.client.deleteWebhook(c.instance_id);
    await query(
      'UPDATE public.crm_knjpro_settings SET webhook_url=NULL,webhook_secret_encrypted=NULL,updated_at=now() WHERE company_id=$1',
      [req.user.company_id]).catch(e => { if (e?.code !== '42703' && e?.code !== '42P01') throw e; });
    res.json({deleted: true, webhook_configured: false});
  });
  // Pull KNJ history (contacts, names, numbers, bot replies) into the CRM.
  route('post', '/sync-history', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const c = await configured(req, res); if (!c) return;
    const result = await syncKnjproHistory(req.user.company_id, {client: c.client, cfg: c});
    res.json({ok: true, ...result});
  });
  route('get', '/conversations', async (req, res) => {
    const c = await configured(req, res); if (!c) return;
    res.json(await c.client.listConversations(c.instance_id, {limit: 50}));
  });
}
