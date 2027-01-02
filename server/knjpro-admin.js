import {createHash, randomBytes} from 'node:crypto';
import {query} from './db.js';
import {createKnjproClient, validateSettingsPatch, validateConfig, validateWebhookConfig, KNJ_WEBHOOK_EVENTS, filterKnjproInstances, knjproInstanceState, fetchKnjproOptions, validateKnjproSelection, validateWhatsappOfficial, normalizeWhatsappChannel} from './knjpro.js';
import {invalidateConversationList} from './conversation-queries.js';
import {
  knjproCompanyConfig, knjproMessagingReady, knjproWebhookReady,
  encryptKnjproValue as encryptToken, decryptKnjproValue, syncKnjproHistory
} from './knjpro-messaging.js';
import {readRoutingDirectory} from './agent-areas.js';
import {syncRoutingAgentsToKnj} from './knj-routing-sync.js';

// Optional KNJ BOT CLOUD provider (admin + messaging). Disabled by default
// (KNJPRO_ENABLED=true required). Per-company config in crm_knjpro_settings
// (scripts/knjpro.sql + scripts/knjpro-messaging.sql +
// scripts/knjpro-global-key.sql + scripts/knjpro-global-admin.sql,
// applied manually); env pilot fallback for
// one company. Token and webhook secret only in the backend, AES-256-GCM
// encrypted at rest, never returned.
//
// Global vs company key: a global KNJ key lists every KNJ company in the
// selectors, so an owner can take e.g. Barão/bot 4 instead of Mathias/bot 3
// for their CRM company. Isolation is by the saved row: each CRM company
// operates only the KNJ company/bot/instance its owner saved, a bot/instance
// already claimed by another CRM company cannot be taken over, only the
// owner (never agent/manager/support mode) can view or change any of this,
// and every save is audited (who, when, which KNJ company/bot, key scope —
// never the token).
const NUM = /^[1-9][0-9]{0,17}$/;
export {encryptToken};

export const knjproServerEnabled = () => process.env.KNJPRO_ENABLED === 'true';

export function registerKnjproAdmin(app, auth, deps = {}) {
  const queryFn = deps.queryFn || query;
  const companyConfig = deps.companyConfig || knjproCompanyConfig;
  const createClient = deps.createClient || createKnjproClient;
  const encrypt = deps.encrypt || encryptToken;
  const decrypt = deps.decrypt || decryptKnjproValue;
  const fetchOptions = deps.fetchOptions || fetchKnjproOptions;
  const serverEnabled = deps.serverEnabled || knjproServerEnabled;
  const syncHistory = deps.syncHistory || syncKnjproHistory;
  const messagingReady = deps.messagingReady || knjproMessagingReady;
  const syncRoutingAgents = deps.syncRoutingAgents ||
    ((companyId, syncDeps) => syncRoutingAgentsToKnj(companyId, queryFn, syncDeps));
  const webhookReady = deps.webhookReady || knjproWebhookReady;
  const isPlatformAdmin = deps.isPlatformAdmin || (async userId => {
    const r = await queryFn(
      `SELECT 1 FROM public.crm_platform_admins a
       JOIN public.users u ON u.id=a.user_id
       WHERE a.user_id=$1 AND u.is_active=true LIMIT 1`, [userId]);
    return !!r.rowCount;
  });
  const optionsCache = new Map();
  const root = '/api/knjpro';
  // Company owner, or verified global admin in support mode on the active
  // company, for everything. Support mode alone is never trusted: platform
  // admin membership is re-checked in the database on every request, so a
  // revoked global admin (or a forged support flag) gets 403. The config
  // routes stay reachable even when KNJPRO_ENABLED is off so the form can
  // be seen/filled and the missing server flag is visible, instead of the
  // panel silently hiding it.
  async function configGuard(req, res, next) {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.user?.support_mode) {
        if (req.user?.role !== 'owner' || !(await isPlatformAdmin(req.user.id))) {
          return res.status(403).json({error: 'Forbidden', code: 'forbidden'});
        }
        req.knjproActor = {mode: 'global_admin_support', support_mode: true,
          platform_admin: true, company_id: req.user.company_id,
          home_company_id: req.user.home_company_id || null};
      } else if (req.user?.role === 'owner') {
        req.knjproActor = {mode: 'owner', support_mode: false,
          platform_admin: false, company_id: req.user.company_id,
          home_company_id: req.user.company_id};
      } else {
        return res.status(403).json({error: 'Forbidden', code: 'forbidden'});
      }
    } catch {
      return res.status(403).json({error: 'Forbidden', code: 'forbidden'});
    }
    next();
  }
  function guard(req, res, next) {
    return configGuard(req, res, () => {
      if (!serverEnabled()) return res.status(404).json({error: 'KNJPRO_ENABLED no está activo en el servidor', code: 'knjpro_disabled'});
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
      res.status(err.status || 502).json({error: err.status ? err.message : 'KNJ request failed',
        ...(err.code ? {code: err.code} : {})});
    }
  });
  async function configured(req, res) {
    const cfg = await companyConfig(req.user.company_id);
    if (!cfg || !cfg.enabled) { res.status(404).json({error: 'KNJ no está habilitado para esta empresa', code: 'knjpro_company_disabled'}); return null; }
    if (!cfg.token || !NUM.test(cfg.instance_id || '')) { res.status(503).json({error: 'KNJ sin configurar: falta instancia o token', code: 'knjpro_not_configured'}); return null; }
    return {...cfg, client: createClient({token: cfg.token})};
  }
  const WEBHOOK_EVENTS = KNJ_WEBHOOK_EVENTS; // message events + appointment.* agenda sync
  function webhookOrigin(req) {
    const candidates = [deps.webhookOrigin, process.env.PUBLIC_APP_URL,
      process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : null,
      req.headers?.origin,
      req.headers?.host ? 'https://' + req.headers.host : null];
    for (const c of candidates) {
      try { const u = new URL(String(c || ''));
        if (u.protocol === 'https:' && !u.username && !u.password) return u.origin;
      } catch {}
    }
    return null;
  }
  async function setWebhookWithFallback(client, instanceId, webhook) {
    let events = webhook.events;
    try { return {remote: await client.setWebhook(instanceId, webhook), events}; }
    catch (e) {
      if (![400, 422].includes(e?.status)) throw e;
      // Older KNJ without agenda/parity events (or without message.sent):
      // degrade the subscription instead of failing registration entirely.
      const agenda = ['appointment.created', 'appointment.updated', 'appointment.cancelled'];
      if (events.some(ev => agenda.includes(ev))) {
        events = events.filter(ev => !agenda.includes(ev));
        return setWebhookWithFallback(client, instanceId, {...webhook, events});
      }
      const parity = ['message.reaction', 'message.edited', 'message.deleted'];
      if (events.some(ev => parity.includes(ev))) {
        events = events.filter(ev => !parity.includes(ev));
        return setWebhookWithFallback(client, instanceId, {...webhook, events});
      }
      if (!events.includes('message.sent')) throw e;
      events = events.filter(ev => ev !== 'message.sent');
      return {remote: await client.setWebhook(instanceId, {...webhook, events}), events};
    }
  }
  // Automatic webhook: saving an enabled KNJ config registers it, no manual
  // step. Idempotent: an already-correct remote webhook is left alone, a
  // different remote webhook that this CRM company did not save is never
  // overwritten (it may belong to another company/system).
  async function ensureWebhook(req, {token, instanceId, savedUrl, savedSecretEncrypted, providedSecret}) {
    const origin = webhookOrigin(req);
    const url = savedUrl || (origin ? origin + '/api/webhooks/knjpro' : null);
    if (!url) return {status: 'error', error: 'webhook_origin_missing',
      message: 'No se pudo determinar la URL pública del CRM (PUBLIC_APP_URL) para registrar el webhook automáticamente.'};
    const localSecret = providedSecret ||
      (savedSecretEncrypted ? decrypt(savedSecretEncrypted) : null);
    const client = createClient({token});
    let remote = null;
    try { remote = (await client.getWebhook(instanceId))?.data || null; }
    catch (e) { if (e?.status !== 404) throw e; }
    const remoteEvents = Array.isArray(remote?.events) ? remote.events : [];
    const remoteOk = remote && remote.url === url && remote.enabled !== false &&
      WEBHOOK_EVENTS.every(ev => remoteEvents.includes(ev));
    if (remoteOk && localSecret) {
      await queryFn('UPDATE public.crm_knjpro_settings SET webhook_url=$2,webhook_secret_encrypted=$3,updated_at=now() WHERE company_id=$1',
        [req.user.company_id, url, encrypt(localSecret)]);
      return {status: 'already_registered', url, events: remoteEvents};
    }
    if (remote && remote.url && remote.url !== url && remote.url !== savedUrl) {
      return {status: 'conflict', url, remote_url: remote.url, error: 'webhook_conflict',
        message: 'La instancia ya tiene un webhook distinto registrado; no se pisó. Revisalo antes de reemplazarlo.'};
    }
    const secret = localSecret || randomBytes(32).toString('hex');
    const {events} = await setWebhookWithFallback(client, instanceId,
      {url, secret, events: WEBHOOK_EVENTS, enabled: true});
    await queryFn('UPDATE public.crm_knjpro_settings SET webhook_url=$2,webhook_secret_encrypted=$3,updated_at=now() WHERE company_id=$1',
      [req.user.company_id, url, encrypt(secret)]);
    return {status: 'registered', url, events,
      message_sent_supported: events.includes('message.sent')};
  }
  // Last config change for this CRM company, owner-visible in the panel.
  // Degrades to the settings-row metadata, then to null, until
  // scripts/knjpro-global-key.sql is applied. Never includes the token.
  async function lastAudit(companyId, cfg) {
    const select = cols => queryFn(
      `SELECT a.knj_company_id,a.bot_id,a.instance_id,a.key_scope,a.enabled,${cols}
              a.created_at AS configured_at,u.name AS configured_by_name,
              u.email AS configured_by_email
       FROM public.crm_knjpro_config_audit a
       LEFT JOIN public.users u ON u.id=a.configured_by
       WHERE a.company_id=$1 ORDER BY a.created_at DESC LIMIT 1`, [companyId]);
    try {
      let r;
      try {
        r = await select('a.action,a.actor_mode,a.actor_home_company_id,a.provider,');
      } catch (e) {
        if (e?.code !== '42703') throw e;
        r = await select('');
      }
      if (r.rowCount) return {...r.rows[0],
        action: r.rows[0].action || 'config_save',
        actor_mode: r.rows[0].actor_mode || null,
        actor_home_company_id: r.rows[0].actor_home_company_id || null,
        provider: r.rows[0].provider || null,
        knj_company_id: r.rows[0].knj_company_id ? String(r.rows[0].knj_company_id) : null,
        bot_id: r.rows[0].bot_id ? String(r.rows[0].bot_id) : null,
        instance_id: r.rows[0].instance_id ? String(r.rows[0].instance_id) : null};
    } catch (e) { if (e?.code !== '42P01' && e?.code !== '42703') throw e; }
    if (!cfg?.configured_at && !cfg?.key_scope) return null;
    return {action: 'config_save', actor_mode: cfg.configured_actor_mode || null,
      actor_home_company_id: null, provider: null,
      knj_company_id: cfg.knj_company_id || null, bot_id: cfg.bot_id || null,
      instance_id: cfg.instance_id || null, key_scope: cfg.key_scope || null,
      enabled: !!cfg.enabled, configured_at: cfg.configured_at || null,
      configured_by_name: null, configured_by_email: null};
  }
  async function recordAudit(req, details) {
    const actorMode = req.knjproActor?.mode ||
      (req.user?.support_mode ? 'global_admin_support' : 'owner');
    const base = [req.user.company_id, req.user.id || null, details.knj_company_id,
      details.bot_id, details.instance_id, details.knj_company_name,
      details.bot_name, details.key_scope, details.visible_company_count || 0,
      details.enabled, details.token_replaced,
      details.previous?.knj_company_id || null,
      details.previous?.bot_id || null, details.previous?.instance_id || null];
    try {
      await queryFn(
        `INSERT INTO public.crm_knjpro_config_audit
           (company_id,configured_by,knj_company_id,bot_id,instance_id,
            knj_company_name,bot_name,key_scope,visible_company_count,enabled,
            token_replaced,previous_knj_company_id,previous_bot_id,previous_instance_id,
            action,actor_mode,actor_home_company_id,provider)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [...base, details.action || 'config_save', actorMode,
         req.knjproActor?.home_company_id || req.user.home_company_id || null,
         details.provider || null]);
      return true;
    } catch (e) {
      if (e?.code === '42P01') return false;
      if (e?.code !== '42703') throw e;
      // Actor columns not applied yet (scripts/knjpro-global-admin.sql):
      // still record who configured what, just without the actor mode.
      try {
        await queryFn(
          `INSERT INTO public.crm_knjpro_config_audit
             (company_id,configured_by,knj_company_id,bot_id,instance_id,
              knj_company_name,bot_name,key_scope,visible_company_count,enabled,
              token_replaced,previous_knj_company_id,previous_bot_id,previous_instance_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, base);
        return true;
      } catch (e2) {
        if (e2?.code === '42P01' || e2?.code === '42703') return false;
        throw e2;
      }
    }
  }
  route('get', '/config', async (req, res) => {
    const cfg = await companyConfig(req.user.company_id).catch(() => null);
    // Distinguish "table not applied yet" from "simply not configured".
    let dbStatus = 'ok';
    try { await queryFn('SELECT webhook_url FROM public.crm_knjpro_settings LIMIT 0'); }
    catch (e) { dbStatus = e?.code === '42P01' ? 'missing_table' : e?.code === '42703' ? 'missing_columns' : 'error'; }
    res.json({
      server_enabled: serverEnabled(), db_status: dbStatus,
      enabled: !!cfg?.enabled, configured: !!cfg?.token, source: cfg?.source || null,
      knj_company_id: cfg?.knj_company_id || null, bot_id: cfg?.bot_id || null,
      instance_id: cfg?.instance_id || null,
      messaging: messagingReady(cfg),
      webhook_configured: !!cfg?.webhook_secret, webhook_ready: webhookReady(cfg),
      webhook_url: cfg?.webhook_url || null, commercial_phone: cfg?.commercial_phone || null,
      webhook_endpoint: '/api/webhooks/knjpro',
      // Scope of the saved key as last detected ('global' sees every KNJ
      // company) plus who configured which KNJ company/bot and when.
      key_scope: cfg?.key_scope || null,
      global_key: cfg?.key_scope === 'global',
      knj_company_name: cfg?.knj_company_name || null,
      bot_name: cfg?.bot_name || null,
      actor: req.knjproActor || null,
      audit: await lastAudit(req.user.company_id, cfg).catch(() => null)
    });
  }, configGuard);
  route('put', '/config', async (req, res) => {
    const v = validateConfig(req.body);
    let existing;
    try {
      existing = await queryFn(
        'SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,webhook_secret_encrypted,webhook_url FROM public.crm_knjpro_settings WHERE company_id=$1',
        [req.user.company_id]);
    } catch (e) {
      if (e?.code === '42703') throw Object.assign(new Error('Run scripts/knjpro-messaging.sql first'), {status: 503});
      if (e?.code === '42P01') throw Object.assign(new Error('Run scripts/knjpro.sql first'), {status: 503});
      throw e;
    }
    const previous = existing.rows[0] ? {
      knj_company_id: existing.rows[0].knj_company_id ? String(existing.rows[0].knj_company_id) : null,
      bot_id: existing.rows[0].bot_id ? String(existing.rows[0].bot_id) : null,
      instance_id: existing.rows[0].instance_id ? String(existing.rows[0].instance_id) : null} : null;
    const encrypted = v.api_token ? encrypt(v.api_token) : existing.rows[0]?.api_token_encrypted || null;
    if (v.enabled && !encrypted) throw new TypeError('Token required to enable KNJ');
    const webhookSecret = v.webhook_secret ? encrypt(v.webhook_secret) : existing.rows[0]?.webhook_secret_encrypted || null;
    const webhookUrl = v.webhook_url !== undefined ? v.webhook_url : existing.rows[0]?.webhook_url || null;
    const commercialPhone = v.commercial_phone !== undefined ? v.commercial_phone : null;
    // Isolation claim: a KNJ bot/instance already taken by another CRM
    // company cannot be taken over from here, even with a global key. The
    // other company is never named. Reconfiguring this same CRM company
    // (e.g. Mathias/bot 3 -> Barão/bot 4) stays allowed for its owner/global admin.
    if (v.bot_id || v.instance_id) {
      const claimed = await queryFn(
        `SELECT 1 FROM public.crm_knjpro_settings
         WHERE company_id<>$1 AND (($2::bigint IS NOT NULL AND bot_id=$2::bigint)
           OR ($3::bigint IS NOT NULL AND instance_id=$3::bigint)) LIMIT 1`,
        [req.user.company_id, v.bot_id, v.instance_id]).catch(e => {
          if (e?.code === '42P01' || e?.code === '42703') return {rowCount: 0};
          throw e;
        });
      if (claimed.rowCount) throw Object.assign(new Error(
        'Ese bot/instancia KNJ ya está configurado en otra empresa del CRM. ' +
        'Liberalo primero desde esa empresa (su owner o un admin global en soporte) antes de tomarlo acá.'),
        {status: 409, code: 'knjpro_already_claimed'});
    }
    // Validate the selection against what the effective token can see, and
    // detect global vs company key for the warning + audit. A global key may
    // pick any visible company; mismatched/invisible IDs are rejected. If
    // KNJ lists nothing (limited key without read scopes, or unavailable),
    // manual IDs keep working unverified, as before.
    let selection = {ok: true, verified: false, errors: [], key_scope: 'unknown',
      global_key: false, visible_company_count: 0, company: null, bot: null};
    const effectiveToken = v.api_token ||
      (existing.rows[0]?.api_token_encrypted
        ? decrypt(existing.rows[0].api_token_encrypted) : null);
    if (effectiveToken && (v.knj_company_id || v.bot_id || v.instance_id)) {
      const options = await fetchOptions(createClient({token: effectiveToken}));
      selection = validateKnjproSelection(options, v);
      if (!selection.ok) throw Object.assign(new Error(
        'La empresa/bot/instancia elegida no coincide con lo que ve el token guardado (' +
        selection.errors.join(', ') + '). Actualizá las opciones y elegí de la lista.'),
        {status: 409, code: 'knjpro_selection_mismatch', errors: selection.errors});
    }
    const audit = {
      knj_company_id: v.knj_company_id, bot_id: v.bot_id, instance_id: v.instance_id,
      knj_company_name: selection.company?.name || null,
      bot_name: selection.bot?.name || null,
      key_scope: selection.key_scope,
      visible_company_count: selection.visible_company_count || 0,
      enabled: v.enabled, token_replaced: !!v.api_token, previous};
    const base = [req.user.company_id, v.knj_company_id, v.bot_id, v.instance_id,
      encrypted, v.enabled, webhookUrl, webhookSecret];
    try {
      await queryFn(
        `INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone,key_scope,knj_company_name,bot_name,configured_by,configured_at,configured_actor_mode)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),$14)
         ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,
           instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,
           webhook_url=EXCLUDED.webhook_url,webhook_secret_encrypted=EXCLUDED.webhook_secret_encrypted,
           commercial_phone=COALESCE(EXCLUDED.commercial_phone,public.crm_knjpro_settings.commercial_phone),
           key_scope=EXCLUDED.key_scope,knj_company_name=EXCLUDED.knj_company_name,
           bot_name=EXCLUDED.bot_name,configured_by=EXCLUDED.configured_by,
           configured_at=now(),configured_actor_mode=EXCLUDED.configured_actor_mode,updated_at=now()`,
        [...base, commercialPhone, audit.key_scope, audit.knj_company_name,
         audit.bot_name, req.user.id || null, req.knjproActor?.mode || 'owner']);
    } catch (e) {
      if (e?.code === '23505') throw Object.assign(new Error(
        'Ese bot/instancia KNJ ya está configurado en otra empresa del CRM.'),
        {status: 409, code: 'knjpro_already_claimed'});
      if (e?.code !== '42703') throw e;
      // Older schema: parity and/or global-key SQL not applied yet.
      try {
        await queryFn(
          `INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted,commercial_phone)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,
             instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,
             webhook_url=EXCLUDED.webhook_url,webhook_secret_encrypted=EXCLUDED.webhook_secret_encrypted,
             commercial_phone=COALESCE(EXCLUDED.commercial_phone,public.crm_knjpro_settings.commercial_phone),updated_at=now()`,
          [...base, commercialPhone]);
      } catch (e2) {
        if (e2?.code === '23505') throw Object.assign(new Error(
          'Ese bot/instancia KNJ ya está configurado en otra empresa del CRM.'),
          {status: 409, code: 'knjpro_already_claimed'});
        if (e2?.code !== '42703') throw e2;
        await queryFn(
          `INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled,webhook_url,webhook_secret_encrypted)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,
             instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,
             webhook_url=EXCLUDED.webhook_url,webhook_secret_encrypted=EXCLUDED.webhook_secret_encrypted,updated_at=now()`,
          base);
      }
    }
    const audited = await recordAudit(req, audit);
    // Selecting a different KNJ company/bot must not serve stale options.
    optionsCache.delete(String(req.user.company_id));
    // A newly configured company (e.g. Barão/bot 4) has no chats in
    // Conversaciones until history is imported: the webhook only brings
    // future messages, and only once registered. Import existing history
    // right on save when the selection changed or KNJ was just enabled, so
    // chats are visible without hunting for the manual sync button. A sync
    // failure never undoes the saved config; it is reported instead.
    let historySync = null;
    const selectionChanged = !previous ||
      previous.knj_company_id !== (v.knj_company_id ? String(v.knj_company_id) : null) ||
      previous.bot_id !== (v.bot_id ? String(v.bot_id) : null) ||
      previous.instance_id !== (v.instance_id ? String(v.instance_id) : null);
    if (v.enabled && effectiveToken && v.instance_id && (selectionChanged || req.body?.sync_history === true)) {
      try {
        historySync = await syncHistory(req.user.company_id, {
          client: createClient({token: effectiveToken}),
          cfg: {instance_id: String(v.instance_id), bot_id: v.bot_id ? String(v.bot_id) : null,
            knj_company_id: v.knj_company_id ? String(v.knj_company_id) : null, token: effectiveToken}});
        invalidateConversationList(req.user.company_id);
      } catch (e) {
        historySync = {error: e?.code || 'sync_failed', message: e?.message || 'History sync failed'};
      }
    }
    let webhookAuto = null;
    if (v.enabled && effectiveToken && v.instance_id) {
      try {
        webhookAuto = await ensureWebhook(req, {token: effectiveToken,
          instanceId: String(v.instance_id), savedUrl: webhookUrl,
          savedSecretEncrypted: webhookSecret, providedSecret: v.webhook_secret || null});
        if (['registered', 'already_registered'].includes(webhookAuto.status)) {
          await recordAudit(req, {...audit, action: 'webhook_register_auto'}).catch(() => false);
        }
      } catch (e) {
        webhookAuto = {status: 'error', error: e?.code || 'webhook_register_failed',
          message: e?.message || 'No se pudo registrar el webhook automáticamente.'};
      }
    }
    const webhookDone = webhookAuto
      ? ['registered', 'already_registered'].includes(webhookAuto.status)
      : !!(webhookUrl && webhookSecret);
    // Saving the KNJ config syncs ONLY this company's active
    // user-created areas to the bot (routing_agents), so a newly
    // selected bot (e.g. Barão) never transfers to invented/inactive
    // areas. Failure is reported, never undoes the saved config.
    let routingSync = null;
    if (v.enabled && effectiveToken && v.bot_id) {
      routingSync = await syncRoutingAgents(req.user.company_id, {
        token: effectiveToken, botId: String(v.bot_id), enabled: true,
        createClient});
    }
    res.json({saved: true, history_sync: historySync, webhook_auto: webhookAuto,
      knj_routing_sync: routingSync,
      webhook_pending: !webhookDone, server_enabled: serverEnabled(), enabled: v.enabled,
      configured: !!encrypted, webhook_configured: webhookDone || !!webhookSecret,
      knj_company_id: v.knj_company_id, bot_id: v.bot_id, instance_id: v.instance_id,
      knj_company_name: audit.knj_company_name, bot_name: audit.bot_name,
      key_scope: audit.key_scope, global_key: audit.key_scope === 'global',
      visible_company_count: audit.visible_company_count,
      selection_verified: selection.verified, audited, actor: req.knjproActor || null});
  }, configGuard);
  // Discover the real instance ID with the saved token: the KNJ UI does not
  // expose it, and hand-typing it (e.g. the company ID) breaks status/webhook.
  route('get', '/instances', async (req, res) => {
    const cfg = await companyConfig(req.user.company_id);
    if (!cfg?.token) return res.status(503).json({error: 'KNJ sin configurar: guardá primero el token para detectar la instancia', code: 'knjpro_not_configured'});
    const companyId = req.query?.knj_company_id || cfg.knj_company_id || null;
    const botId = req.query?.bot_id || cfg.bot_id || null;
    const client = createClient({token: cfg.token});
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
  // the owner/global admin picks instead of hand-typing IDs. Cached per CRM company for
  // 60 s (the panel loads it once on open; Actualizar passes refresh=1), so
  // opening Configuración never becomes a request burst against KNJ. The
  // payload carries key_scope/global_key so the panel can warn when the
  // saved key is global; the token itself is never in the payload or cache
  // (only its hash, to notice a token change).
  route('get', '/options', async (req, res) => {
    const cfg = await companyConfig(req.user.company_id);
    if (!cfg?.token) return res.status(503).json({error: 'KNJ sin configurar: guardá primero el token para ver las opciones', code: 'knjpro_not_configured'});
    const key = String(req.user.company_id);
    const tokenHash = createHash('sha256').update(cfg.token).digest('hex');
    const hit = optionsCache.get(key);
    if (hit && req.query?.refresh !== '1' && Date.now() - hit.at < 60000 && hit.tokenHash === tokenHash) {
      return res.json({...hit.data, cached: true});
    }
    const data = await fetchOptions(createClient({token: cfg.token}));
    const payload = {...data, current: {knj_company_id: cfg.knj_company_id || null,
      bot_id: cfg.bot_id || null, instance_id: cfg.instance_id || null}};
    optionsCache.set(key, {at: Date.now(), tokenHash, data: payload});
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
    // Every KNJ settings save re-syncs routing_agents from the CRM:
    // only active areas created by the user in THIS company, with
    // their real responsible. Any client-sent list is replaced, and
    // deactivated/deleted areas leave the bot on this save.
    let routingSync = null;
    try {
      const directory = await readRoutingDirectory(req.user.company_id, queryFn);
      patch.conversation_settings = {...(patch.conversation_settings || {}),
        routing_areas: directory.routing_areas,
        routing_agents: directory.routing_agents};
      routingSync = {status: 'synced', areas: directory.routing_areas,
        routing_areas: directory.routing_areas};
    } catch (e) {
      routingSync = {status: 'error',
        error: e?.code || e?.message || 'knj_routing_sync_failed'};
      if (patch.conversation_settings) {
        delete patch.conversation_settings.routing_agents;
        delete patch.conversation_settings.routing_areas;
        if (!Object.keys(patch.conversation_settings).length) {
          delete patch.conversation_settings;
        }
        if (!Object.keys(patch).length) {
          return res.status(502).json({
            error: 'No se pudieron sincronizar las áreas activas a KNJ',
            code: 'knj_routing_sync_failed', knj_routing_sync: routingSync});
        }
      }
    }
    const remote = await c.client.updateSettings(c.bot_id, patch);
    res.json({...remote, knj_routing_sync: routingSync});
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
    // Older KNJ deployments reject message.sent: register what they support.
    const {remote, events: eventsRegistered} =
      await setWebhookWithFallback(c.client, c.instance_id, webhook);
    await queryFn(
      'UPDATE public.crm_knjpro_settings SET webhook_url=$2,webhook_secret_encrypted=$3,updated_at=now() WHERE company_id=$1',
      [req.user.company_id, webhook.url, encrypt(webhook.secret)]).catch(e => {
        if (e?.code === '42703' || e?.code === '42P01') throw Object.assign(new Error('Run scripts/knjpro-messaging.sql first'), {status: 503});
        throw e;
      });
    const audited = await recordAudit(req, {action: 'webhook_register',
      knj_company_id: c.knj_company_id || null, bot_id: c.bot_id || null,
      instance_id: c.instance_id || null, knj_company_name: c.knj_company_name || null,
      bot_name: c.bot_name || null, key_scope: c.key_scope || 'unknown',
      enabled: true, token_replaced: false}).catch(() => false);
    res.json({saved: true, data: remote?.data ?? null, webhook_configured: true, webhook_url: webhook.url, events_registered: eventsRegistered, message_sent_supported: eventsRegistered.includes('message.sent'), audited, actor: req.knjproActor || null});
  });
  route('delete', '/webhook', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const c = await configured(req, res); if (!c) return;
    await c.client.deleteWebhook(c.instance_id);
    await queryFn(
      'UPDATE public.crm_knjpro_settings SET webhook_url=NULL,webhook_secret_encrypted=NULL,updated_at=now() WHERE company_id=$1',
      [req.user.company_id]).catch(e => { if (e?.code !== '42703' && e?.code !== '42P01') throw e; });
    const audited = await recordAudit(req, {action: 'webhook_delete',
      knj_company_id: c.knj_company_id || null, bot_id: c.bot_id || null,
      instance_id: c.instance_id || null, knj_company_name: c.knj_company_name || null,
      bot_name: c.bot_name || null, key_scope: c.key_scope || 'unknown',
      enabled: true, token_replaced: false}).catch(() => false);
    res.json({deleted: true, webhook_configured: false, audited, actor: req.knjproActor || null});
  });
  // Pull KNJ history (contacts, names, numbers, bot replies) into the CRM.
  route('post', '/sync-history', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    const c = await configured(req, res); if (!c) return;
    const result = await syncHistory(req.user.company_id, {client: c.client, cfg: c});
    invalidateConversationList(req.user.company_id);
    res.json({ok: true, ...result});
  });

  // Official WhatsApp channel (Meta Cloud API), configured from Zarko.
  // Owner only (configGuard: manager/agent get 403 here and the panel is
  // not rendered for them; support mode only for a verified platform
  // admin, audited). Reuses the KNJ credential this company already
  // saved for messaging (crm_knjpro_settings: encrypted token +
  // instance_id) server-to-server; the Meta access token travels from
  // the form to this server and straight to KNJ, is never stored in
  // Zarko, never logged and never returned (normalizeWhatsappChannel
  // whitelists the response). Missing KNJ config and an unreachable KNJ
  // are explicit states the panel can act on, not generic errors.
  async function whatsappChannelTarget(req, res, {write = false} = {}) {
    const notConfigured = reason => {
      res.status(write ? 503 : 200).json({state: 'not_configured', reason,
        code: 'knjpro_not_configured', provider: null, connected: false,
        has_credentials: false,
        error: 'Falta configurar KNJ para esta empresa antes de usar el WhatsApp oficial.'});
      return null;
    };
    if (!serverEnabled()) return notConfigured('knjpro_disabled');
    const cfg = await companyConfig(req.user.company_id).catch(() => null);
    if (!cfg || !cfg.enabled) return notConfigured('company_disabled');
    if (!cfg.token) return notConfigured('missing_token');
    if (!NUM.test(cfg.instance_id || '')) return notConfigured('missing_instance');
    return {...cfg, client: createClient({token: cfg.token})};
  }
  async function whatsappChannelCall(req, res, run, auditAction = null, write = false) {
    const c = await whatsappChannelTarget(req, res, {write});
    if (!c) return;
    try {
      const remote = await run(c);
      const channel = normalizeWhatsappChannel(remote);
      if (auditAction) await recordAudit(req, {action: auditAction,
        knj_company_id: c.knj_company_id || null, bot_id: c.bot_id || null,
        instance_id: c.instance_id || null, knj_company_name: c.knj_company_name || null,
        bot_name: c.bot_name || null, key_scope: c.key_scope || 'unknown',
        enabled: true, token_replaced: false,
        provider: channel.provider}).catch(() => false);
      res.json({state: 'ok', ...channel});
    } catch (err) {
      if (err instanceof TypeError)
        return res.status(400).json({state: 'invalid', code: 'invalid_input',
          error: err.message});
      if (err?.status === 429 || err?.code === 'knjpro_rate_limited')
        return res.status(429).json({state: 'error', code: 'RATE_LIMITED',
          retry_after: err.retryAfter ?? null,
          error: 'Demasiadas solicitudes seguidas a KNJ. Esperá unos segundos y reintentá.'});
      if (err?.status === 401 || err?.status === 403)
        return res.status(502).json({state: 'error', code: 'knj_unauthorized',
          error: 'KNJ rechazó la credencial guardada para esta empresa. Revisá la conexión KNJ de arriba.'});
      if (err?.status === 404)
        return res.status(502).json({state: 'error', code: 'knj_channel_unavailable',
          error: 'KNJ no encontró la instancia o todavía no tiene disponible el canal oficial.'});
      if (err?.status === 400 || err?.status === 422)
        return res.status(422).json({state: 'error',
          code: err.knjCode || 'knj_rejected',
          error: 'KNJ no aceptó los datos de Meta. Revisá el paso 2 y reintentá.'});
      // No HTTP status = KNJ did not answer at all (network/timeout/DNS),
      // and 5xx = KNJ answered broken: both are "sin conexión con KNJ"
      // for the owner, with a retry, never a bare failure.
      return res.status(502).json({state: 'knj_unreachable',
        code: 'knj_unreachable',
        error: 'Sin conexión con KNJ en este momento. Reintentá en unos segundos; si sigue, avisá a soporte KNJ.'});
    }
  }
  route('get', '/whatsapp-channel', async (req, res) => {
    await whatsappChannelCall(req, res, c => c.client.whatsappChannel(c.instance_id));
  }, configGuard);
  route('post', '/whatsapp-channel/official', async (req, res) => {
    // Validate (and drop unknown fields) before anything leaves Zarko;
    // a TypeError here answers 400 with the field name only, no values.
    const body = validateWhatsappOfficial(req.body);
    await whatsappChannelCall(req, res,
      c => c.client.connectWhatsappOfficial(c.instance_id, body),
      'whatsapp_official_connect', true);
  }, configGuard);
  route('post', '/whatsapp-channel/test', async (req, res) => {
    await whatsappChannelCall(req, res, c => c.client.testWhatsappChannel(c.instance_id), null, true);
  }, configGuard);
  route('post', '/whatsapp-channel/disconnect', async (req, res) => {
    if (req.body?.confirm !== true) throw new TypeError('Explicit confirmation required');
    await whatsappChannelCall(req, res,
      c => c.client.disconnectWhatsappChannel(c.instance_id),
      'whatsapp_channel_disconnect', true);
  }, configGuard);
  route('get', '/conversations', async (req, res) => {
    const c = await configured(req, res); if (!c) return;
    res.json(await c.client.listConversations(c.instance_id, {limit: 50}));
  });
}
