// Global AI reactivation rule (all companies, all attending AIs):
//
// 1. Manual: an agent reactivates the AI ("Reactivar IA" button or the
//    per-provider pause toggle). The AI attends again and may transfer
//    the chat to another area — or the same one — when the pending
//    customer message needs it: only active areas the user created in
//    Configurar áreas for THIS company, >=65%, naming agent + area to
//    the client, with the assignment modal for the new responsible.
// 2. Automatic: a customer waiting >10 minutes with no human/AI reply
//    in a human-paused chat or in the general queue reactivates the AI
//    by itself; then it may transfer the same way.
//
// "Waiting" = the last customer message has no reply after it. A human
// (or AI) reply answers it and resets the clock: only a newer customer
// message starts a new 10-minute window. Closed conversations and
// customers who are not waiting never reactivate.
//
// Attending the pending message, per existing architecture: no provider
// exposes "generate a reply to an already-received message" to the CRM
// (KNJ: PATCH conversation ai_enabled; BuilderBot/Sistema IA 2: blacklist
// remove; Plataforma/Evolution is transport only). Reactivation therefore
// (a) unpauses every attending AI for the phone, (b) immediately
// reclassifies/routes the pending message in the CRM (transfer, modal,
// derivation notice naming agent + area), and (c) leaves the AI active
// so it answers the customer's next message — or the pending one itself
// if the provider replies on unpause, whose webhook then routes/derives
// through the usual path. It never fabricates a customer message.
//
// Visibility is untouched: agents only reactivate/see their own chats,
// owner/manager/global-admin see every chat with responsible + area.
// The sweep is one bounded candidate query per minute (no frontend
// polling added; existing polls surface the notice/modal), sequential
// per chat, deduped per pending message, multiempresa by company_id.

import {setAllAiPaused, normalizePhone} from './human-takeover.js';
import {routeInboundByArea, maybeSendDerivationNotice} from './agent-areas.js';
import {syncContactOpportunitySafe} from './contact-opportunity-sync.js';

export const AI_REACTIVATION_IDLE_MS = 10 * 60_000;
export const AI_REACTIVATION_SWEEP_MS = 60_000;
// A derivation message to the client for a very old pending message
// would be spam; routing/modal still happen, only the client notice
// is skipped for automatic reactivations older than this.
const DERIVATION_MAX_PENDING_MS = 24 * 60 * 60_000;

const missingSchema = e => ['42P01', '42703'].includes(e?.code);
const timeMs = value => {
  const t = value instanceof Date ? value.getTime()
    : value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

// Pure decision for the automatic rule. Inputs are the conversation's
// last inbound/outbound instants (and last message direction when the
// caller has it, which breaks same-timestamp ties).
export function evaluateAutoReactivation({
  status = 'open', attentionMode = 'ai', assigneeId = null,
  aiPaused = false, lastInboundAt = null, lastOutboundAt = null,
  lastDirection = null, now = new Date(),
  idleMs = AI_REACTIVATION_IDLE_MS
} = {}) {
  const nowMs = timeMs(now) ?? Date.now();
  if (status && status !== 'open') {
    return {reactivate: false, reason: 'closed', waiting: false};
  }
  const inboundMs = timeMs(lastInboundAt);
  if (inboundMs === null) {
    return {reactivate: false, reason: 'no_customer_message', waiting: false};
  }
  const outboundMs = timeMs(lastOutboundAt);
  const answered = lastDirection === 'outbound' ||
    (lastDirection !== 'inbound' && outboundMs !== null &&
     outboundMs > inboundMs);
  if (answered) {
    // Human/AI already replied: the customer is not waiting and the
    // clock only restarts with a newer customer message.
    return {reactivate: false, reason: 'already_answered', waiting: false,
      last_inbound_at: new Date(inboundMs).toISOString(),
      last_outbound_at: outboundMs === null ? null
        : new Date(outboundMs).toISOString()};
  }
  const waitingMs = nowMs - inboundMs;
  const eligible = attentionMode === 'human' || !assigneeId || aiPaused === true;
  if (!eligible) {
    return {reactivate: false, reason: 'ai_already_attending',
      waiting: true, waiting_ms: waitingMs};
  }
  if (waitingMs <= idleMs) {
    return {reactivate: false, reason: 'within_10_minutes',
      waiting: true, waiting_ms: waitingMs};
  }
  return {reactivate: true, reason: 'idle_over_10_minutes',
    waiting: true, waiting_ms: waitingMs,
    waiting_since: new Date(inboundMs).toISOString()};
}

export const reactivationNoticeText = (trigger, actorName = null) =>
  trigger === 'auto_idle'
    ? '🤖 IA reactivada automática por 10 min sin respuesta'
    : '🤖 IA reactivada por agente' +
      (actorName ? ' ' + String(actorName).trim().split(/\s+/)[0] : '');

async function loadConversation(queryFn, companyId, conversationId, user) {
  const agent = user?.role === 'agent';
  const args = [conversationId, companyId, ...(agent ? [user.id] : [])];
  const scope = agent ? ' AND v.assignee_id=$3' : '';
  try {
    const r = await queryFn(
      `SELECT v.id,v.company_id,v.contact_id,v.channel,v.external_id,
              v.status,v.assignee_id,v.assignment_area,v.assignment_source,
              v.assignment_reason,v.assignment_confidence,
              v.assignment_manual,v.attention_mode,v.attention_area,
              v.attention_by,v.attention_updated_at,
              c.name AS contact_name,c.phone,co.name AS company_name,
              u.name AS assignee_name,u.agent_area AS assignee_area,
              li.id AS last_inbound_id,li.body AS last_inbound_body,
              li.created_at AS last_inbound_at,
              lo.created_at AS last_outbound_at,
              lm.direction AS last_direction,
              EXISTS (SELECT 1 FROM messages n
                       WHERE n.conversation_id=v.id
                         AND n.direction='internal'
                         AND n.body LIKE '🤖 IA reactivada%'
                         AND li.created_at IS NOT NULL
                         AND n.created_at>li.created_at)
                AS reactivation_notice_sent
         FROM conversations v
         JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id
         JOIN companies co ON co.id=v.company_id
         LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id
         LEFT JOIN LATERAL (SELECT id,body,created_at FROM messages
                             WHERE conversation_id=v.id AND direction='inbound'
                             ORDER BY created_at DESC,id DESC LIMIT 1) li ON true
         LEFT JOIN LATERAL (SELECT created_at FROM messages
                             WHERE conversation_id=v.id AND direction='outbound'
                             ORDER BY created_at DESC,id DESC LIMIT 1) lo ON true
         LEFT JOIN LATERAL (SELECT direction FROM messages
                             WHERE conversation_id=v.id
                               AND direction IN ('inbound','outbound')
                             ORDER BY created_at DESC,id DESC LIMIT 1) lm ON true
        WHERE v.id=$1 AND v.company_id=$2${scope}`, args);
    return r.rows[0] || null;
  } catch (e) {
    if (!missingSchema(e)) throw e;
    // Attention/area SQL pending: manual reactivation still unpauses the
    // provider; routing/notice degrade like the rest of the feature.
    const r = await queryFn(
      `SELECT v.id,v.company_id,v.contact_id,v.channel,v.external_id,
              v.status,v.assignee_id,c.name AS contact_name,c.phone,
              co.name AS company_name,u.name AS assignee_name
         FROM conversations v
         JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id
         JOIN companies co ON co.id=v.company_id
         LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id
        WHERE v.id=$1 AND v.company_id=$2${scope}`, args);
    return r.rows[0] ? {...r.rows[0], assignment_area: null,
      assignment_source: null, assignment_manual: false,
      attention_mode: 'human', attention_area: null, assignee_area: null,
      attention_updated_at: null, last_inbound_id: null,
      last_inbound_body: null, last_inbound_at: null,
      last_outbound_at: null, last_direction: null,
      reactivation_notice_sent: false, sql_pending: true} : null;
  }
}

// Claim the reactivation exactly once (manual click vs sweep vs another
// replica): optimistic on attention_updated_at. Handing the chat back
// to the AI also clears assignment_manual — the agent explicitly ended
// human attention, so AI routing may transfer it again (>=65%, active
// areas only). Returns false when another worker already claimed it.
async function claimReactivation(queryFn, conv, actorId) {
  try {
    const r = await queryFn(
      `UPDATE conversations
          SET attention_mode='ai',
              attention_area=COALESCE(assignment_area,attention_area),
              attention_by=$3,attention_updated_at=now(),
              assignment_manual=false,updated_at=now()
        WHERE id=$1 AND company_id=$2
          AND attention_updated_at IS NOT DISTINCT FROM $4::timestamptz
        RETURNING id,attention_mode,attention_area`,
      [conv.id, conv.company_id, actorId || null,
       conv.attention_updated_at || null]);
    return r.rowCount > 0;
  } catch (e) {
    if (missingSchema(e)) return true; // label degrades, provider unpause runs
    throw e;
  }
}

// Send the derivation follow-up on whichever channel attends this
// company. Dynamic imports keep provider modules (and their DB/env
// wiring) out of this module's static graph; deps injectable for tests.
async function defaultSendDerivationText(companyId, conversationId, phone, text) {
  const knj = await import('./knjpro-messaging.js');
  const provider = await knj.selectedWhatsappProvider(companyId)
    .catch(() => 'evolution');
  if (provider === 'knjpro') {
    const externalId = await knj.sendKnjproText(companyId, phone, text);
    await knj.insertKnjproOutboundMessage(
      {conversationId, senderId: null, body: text, externalId,
       origin: 'bot'});
    return;
  }
  if (provider === 'builderbot') {
    const bb = await import('./builderbot.js');
    await bb.sendBuilderbotText(companyId, phone, text, conversationId);
    return;
  }
  const evo = await import('./evolution-instances.js');
  await evo.sendEvolutionText(companyId, conversationId, phone, text);
}

// Reactivate the AI for one conversation (manual or automatic).
// user=null is the system sweep; an agent user only touches own chats.
export async function reactivateConversation({
  companyId, conversationId, user = null, trigger = 'manual',
  now = new Date(), force = false
} = {}, queryFn, deps = {}) {
  const conv = await loadConversation(queryFn, companyId, conversationId, user);
  if (!conv) return null;
  const base = {conversation_id: conversationId, company_id: companyId,
    trigger, attention_mode: conv.attention_mode,
    assignee_id: conv.assignee_id, assignee_name: conv.assignee_name || null,
    area: conv.assignment_area || conv.attention_area ||
      conv.assignee_area || null};
  if (conv.status && conv.status !== 'open') {
    return {...base, reactivated: false, reason: 'closed'};
  }
  const evaluation = evaluateAutoReactivation({
    status: conv.status, attentionMode: conv.attention_mode,
    assigneeId: conv.assignee_id, lastInboundAt: conv.last_inbound_at,
    lastOutboundAt: conv.last_outbound_at,
    lastDirection: conv.last_direction, now});
  if (trigger === 'auto_idle') {
    if (!evaluation.reactivate) {
      return {...base, reactivated: false, reason: evaluation.reason,
        waiting: evaluation.waiting, waiting_ms: evaluation.waiting_ms ?? null};
    }
    if (conv.reactivation_notice_sent) {
      // Already reactivated for this pending message: the AI is
      // attending; never spam the thread or the client again.
      return {...base, reactivated: false, reason: 'already_reactivated',
        waiting: true, waiting_ms: evaluation.waiting_ms};
    }
  } else if (!force && conv.attention_mode === 'ai' &&
      conv.reactivation_notice_sent) {
    return {...base, reactivated: false, reason: 'already_reactivated',
      waiting: evaluation.waiting};
  }

  const actorId = user?.id || null;
  if (!await claimReactivation(queryFn, conv, actorId)) {
    return {...base, reactivated: false, reason: 'already_reactivated',
      waiting: evaluation.waiting};
  }

  // Unpause every attending AI for this phone (KNJ + BuilderBot local
  // and remote); a provider the caller just unpaused is skipped so the
  // toggle endpoints do not double their external requests.
  const unpause = deps.setAllAiPaused || setAllAiPaused;
  const ai = await unpause(
    {companyId, phone: conv.phone, paused: false, userId: actorId},
    queryFn, deps);

  // Attend the pending message now: reclassify/route it. Only active
  // user-created areas of this company, >=65% assigns (same or another
  // area; modal fires from the assignment event), invented/inactive
  // areas are rejected with reason and never created.
  let routing = null, derivation = null;
  const pendingBody = evaluation.waiting ? conv.last_inbound_body : null;
  if (pendingBody) {
    const route = deps.routeInboundByArea || routeInboundByArea;
    routing = await route(
      {companyId, conversationId, text: pendingBody}, queryFn)
      .catch(error => ({routed: false, reason: 'error',
        error: error?.code || error?.message}));
    if (routing?.routed) {
      const tooOldForClientNotice = trigger === 'auto_idle' &&
        evaluation.waiting_ms > DERIVATION_MAX_PENDING_MS;
      if (tooOldForClientNotice) {
        derivation = {sent: false, reason: 'old_pending'};
      } else {
        const sendText = deps.sendDerivationText || defaultSendDerivationText;
        const phone = normalizePhone(conv.phone);
        derivation = await maybeSendDerivationNotice(
          {companyId, conversationId, routing, botText: '',
           send: phone
             ? text => sendText(companyId, conversationId, phone, text)
             : null, now: now instanceof Date ? now : new Date(now)},
          queryFn).catch(() => ({sent: false, reason: 'send_failed'}));
      }
    }
  } else {
    await syncContactOpportunitySafe({companyId, conversationId}, queryFn);
  }

  // Visible notice in the chat thread (internal: team only, never sent
  // to the client), with the resulting responsible/area for the owner.
  const area = routing?.area || base.area;
  const assigneeName = routing?.agent_name || base.assignee_name;
  const outcome = routing?.routed
    ? ' · asignado a ' + (assigneeName || 'responsable') +
      (area ? ' · ' + area : '') +
      (routing.confidence ? ' (' + Math.round(routing.confidence * 100) + '%)' : '')
    : routing?.rejected_reason
      ? ' · ' + routing.rejected_reason + ' · cola general'
      : !conv.assignee_id && !routing?.routed ? ' · cola general' : '';
  const notice = reactivationNoticeText(trigger, user?.name) + outcome +
    (pendingBody
      ? ' · La IA atiende el mensaje pendiente y las próximas respuestas.'
      : ' · La IA vuelve a atender las próximas respuestas.');
  let noticeSaved = false;
  try {
    await queryFn(
      `INSERT INTO messages(conversation_id,sender_id,direction,body)
       VALUES($1,$2,'internal',$3)`,
      [conversationId, actorId, notice]);
    noticeSaved = true;
  } catch (e) {
    if (!missingSchema(e)) throw e;
  }

  return {...base, reactivated: true, attention_mode: 'ai',
    reason: trigger === 'auto_idle' ? evaluation.reason : 'manual',
    waiting: evaluation.waiting, waiting_ms: evaluation.waiting_ms ?? null,
    area: area || null,
    assignee_id: routing?.agent_id || conv.assignee_id,
    assignee_name: assigneeName || null,
    ai_paused: false, ...ai,
    routing: routing ? {routed: routing.routed === true,
      reason: routing.reason || null, area: routing.area || null,
      agent_id: routing.agent_id || null,
      agent_name: routing.agent_name || null,
      confidence: routing.confidence ?? null,
      changed: routing.changed === true,
      rejected_area: routing.rejected_area || null,
      rejected_reason: routing.rejected_reason || null} : null,
    derivation, notice, notice_saved: noticeSaved,
    pending_attended: Boolean(pendingBody),
    // Documented architecture: unpaused + routed now; the AI reply to
    // the pending text comes from the provider on unpause or on the
    // customer's next message (no CRM endpoint generates it).
    ai_reply: 'provider_on_unpause_or_next_message'};
}

const CANDIDATE_SQL = `
  SELECT v.id AS conversation_id,v.company_id,
         li.created_at AS last_inbound_at
    FROM conversations v
    JOIN LATERAL (SELECT id,created_at FROM messages
                   WHERE conversation_id=v.id AND direction='inbound'
                   ORDER BY created_at DESC,id DESC LIMIT 1) li ON true
    LEFT JOIN LATERAL (SELECT direction,created_at FROM messages
                        WHERE conversation_id=v.id
                          AND direction IN ('inbound','outbound')
                        ORDER BY created_at DESC,id DESC LIMIT 1) lm ON true
   WHERE v.channel='whatsapp'
     AND (v.status IS NULL OR v.status='open')
     AND (v.attention_mode='human' OR v.assignee_id IS NULL)
     AND lm.direction='inbound'
     AND li.created_at < now() - ($2::int * interval '1 millisecond')
     AND NOT EXISTS (SELECT 1 FROM messages n
                      WHERE n.conversation_id=v.id
                        AND n.direction='internal'
                        AND n.body LIKE '🤖 IA reactivada%'
                        AND n.created_at>li.created_at)
   ORDER BY li.created_at ASC
   LIMIT $1`;

// One sweep: a single bounded candidate query across companies (the
// SECURITY DEFINER helper from scripts/ai-reactivation.sql when it has
// run, so tenant RLS cannot hide other companies; direct query
// otherwise, like the appointment-reminder worker), then sequential
// per-chat reactivation inside each tenant. No request fan-out.
export async function runAiReactivationSweep(queryFn, deps = {}) {
  const limit = Math.max(1, Math.min(50, Number(deps.limit) || 25));
  const now = deps.now || new Date();
  let candidates;
  try {
    const r = await queryFn(
      'SELECT conversation_id,company_id,last_inbound_at ' +
      'FROM public.crm_ai_reactivation_candidates($1,$2)',
      [limit, AI_REACTIVATION_IDLE_MS]);
    candidates = r.rows;
  } catch (e) {
    if (!['42883', '42P01'].includes(e?.code)) {
      if (missingSchema(e)) {
        return {checked: 0, reactivated: 0, skipped: 0,
          reason: 'sql_pending'};
      }
      throw e;
    }
    try {
      const r = await queryFn(CANDIDATE_SQL, [limit, AI_REACTIVATION_IDLE_MS]);
      candidates = r.rows;
    } catch (err) {
      if (missingSchema(err)) {
        return {checked: 0, reactivated: 0, skipped: 0,
          reason: 'sql_pending'};
      }
      throw err;
    }
  }
  const summary = {checked: candidates.length, reactivated: 0,
    skipped: 0, errors: 0, results: []};
  for (const candidate of candidates) {
    const run = () => reactivateConversation(
      {companyId: candidate.company_id,
       conversationId: candidate.conversation_id,
       user: null, trigger: 'auto_idle', now}, queryFn, deps);
    try {
      const result = deps.withTenant
        ? await deps.withTenant(candidate.company_id, run) : await run();
      if (result?.reactivated) summary.reactivated++;
      else summary.skipped++;
      summary.results.push({conversation_id: candidate.conversation_id,
        company_id: candidate.company_id,
        reactivated: result?.reactivated === true,
        reason: result?.reason || null});
    } catch (error) {
      summary.errors++;
      console.warn('[ai-reactivation] sweep chat skipped:',
        error?.code || error?.message);
    }
  }
  return summary;
}

// Server-side minute job (persistent Node/Coolify). Opt out with
// CRM_AI_REACTIVATION_ENABLED=false. First run shortly after boot so a
// restart does not leave waiting customers unattended, then every
// minute; a slow sweep never overlaps itself.
export function startAiReactivationScheduler({query, withTenant = null,
  intervalMs = AI_REACTIVATION_SWEEP_MS, firstDelayMs = 15_000} = {}) {
  if (process.env.CRM_AI_REACTIVATION_ENABLED === 'false') return null;
  let running = false, stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const summary = await runAiReactivationSweep(query, {withTenant});
      if (summary.reactivated || summary.errors) {
        console.info('[ai-reactivation] sweep', JSON.stringify(
          {checked: summary.checked, reactivated: summary.reactivated,
           skipped: summary.skipped, errors: summary.errors}));
      }
    } catch (error) {
      console.error('[ai-reactivation] sweep failed',
        error?.code || error?.message);
    } finally { running = false; }
  };
  const first = setTimeout(() => { void run(); }, firstDelayMs);
  first.unref?.();
  const timer = setInterval(() => { void run(); }, intervalMs);
  timer.unref?.();
  return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
}
