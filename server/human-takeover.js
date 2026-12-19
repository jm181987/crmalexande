// Human takeover: when an agent takes a chat (modal "Atender ahora",
// accepted >=65% assignment, or a human reply) the AI stops answering
// that conversation and the human attends, with the area identified in
// the chat. Reactivating the AI (or unassigning) hands it back.
// Applies to whichever AI attends: KNJ BOT CLOUD (per-conversation pause
// in KNJ + local table) and BuilderBot/Sistema IA 2 on Plataforma/
// Evolution (blacklist + local table). Both stores are written so a
// provider switch never revives the AI mid-takeover. Manual wins while
// the human attends; the chat returns to the AI on explicit reactivate/
// unassign, or automatically after >10 min with the customer waiting
// (server/ai-reactivation.js, which also re-routes the pending message).
// Everything is scoped by company_id; agents only touch their own chats.

const missingSchema = e => ['42P01', '42703'].includes(e?.code);
export const normalizePhone = value => {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
};

export async function setAttentionMode(queryFn, {companyId, conversationId,
  mode, area = null, userId = null}) {
  try {
    const r = await queryFn(
      `UPDATE conversations
          SET attention_mode=$3,
              attention_area=COALESCE($4,assignment_area,attention_area),
              attention_by=$5,attention_updated_at=now(),updated_at=now()
        WHERE id=$1 AND company_id=$2
        RETURNING id,assignee_id,assignment_area,attention_mode,attention_area`,
      [conversationId, companyId, mode, area, userId]);
    return r.rows[0] || null;
  } catch (e) {
    if (missingSchema(e)) return null; // SQL pending: provider pause still applies
    throw e;
  }
}

async function writeLocalPause(queryFn, table, companyId, phone, paused, userId) {
  try {
    if (table === 'crm_knjpro_contact_ai') {
      await queryFn(
        `INSERT INTO public.crm_knjpro_contact_ai(company_id,phone,paused,remote_applied,updated_by)
         VALUES($1,$2,$3,false,$4)
         ON CONFLICT(company_id,phone) DO UPDATE SET paused=EXCLUDED.paused,
           updated_by=EXCLUDED.updated_by,updated_at=now()`,
        [companyId, phone, paused, userId]);
    } else {
      await queryFn(
        `INSERT INTO public.crm_builderbot_contact_ai(company_id,phone,paused,updated_by)
         VALUES($1,$2,$3,$4)
         ON CONFLICT(company_id,phone) DO UPDATE SET paused=EXCLUDED.paused,
           updated_by=EXCLUDED.updated_by,updated_at=now()`,
        [companyId, phone, paused, userId]);
    }
    return true;
  } catch (e) {
    if (missingSchema(e)) return false;
    throw e;
  }
}

// Pause/resume every attending AI for this phone. Remote calls are
// best-effort per provider (only when that provider is configured) and
// reported, never silently assumed. deps injectable for tests.
export async function setAllAiPaused({companyId, phone, paused, userId},
  queryFn, deps = {}) {
  const number = normalizePhone(phone);
  const result = {paused, phone: number, knj: null, builderbot: null, warnings: []};
  if (!number) { result.warnings.push('invalid_phone'); return result; }
  await writeLocalPause(queryFn, 'crm_knjpro_contact_ai', companyId, number, paused, userId);
  await writeLocalPause(queryFn, 'crm_builderbot_contact_ai', companyId, number, paused, userId);
  if (deps.skipKnjpro) {
    // Caller already unpaused KNJ (toggle endpoint): do not repeat the
    // external request.
    result.knj = {paused, remote_applied: true, skipped: true};
  } else try {
    const setKnj = deps.setKnjproAiPaused ||
      (await import('./knjpro-messaging.js')).setKnjproAiPaused;
    const state = await setKnj(companyId, number, paused, userId, {queryFn});
    result.knj = {paused: state.paused, remote_applied: state.remote_applied === true};
    if (state.paused !== paused) result.warnings.push('knj_state_mismatch');
  } catch (e) {
    // KNJ not configured for this company is normal (other AI attends).
    if (!/not_configured|KNJPRO|503/.test(String(e?.code || e?.message || e?.status))) {
      result.warnings.push('knj_pause_failed');
    }
    result.knj = {paused: null, remote_applied: false};
  }
  if (deps.skipBuilderbot) {
    result.builderbot = {paused, remote_applied: true, skipped: true};
  } else try {
    const setBb = deps.setBuilderbotAiPaused ||
      (await import('./builderbot.js')).setBuilderbotAiPaused;
    const state = await setBb(companyId, number, paused, userId, queryFn);
    result.builderbot = state;
    if (state && state.paused !== paused) result.warnings.push('builderbot_state_mismatch');
  } catch (e) {
    if (!/no está configurado|409|503/.test(String(e?.message || e?.status))) {
      result.warnings.push('builderbot_pause_failed');
    }
    result.builderbot = {paused: null, remote_applied: false};
  }
  return result;
}

async function loadConversation(queryFn, companyId, conversationId, user) {
  const agent = user?.role === 'agent';
  const args = [conversationId, companyId, ...(agent ? [user.id] : [])];
  try {
    const r = await queryFn(
      `SELECT v.id,v.assignee_id,v.assignment_area,v.attention_mode,
              v.attention_area,c.phone,u.name AS assignee_name,
              u.agent_area AS assignee_area
         FROM conversations v
         JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id
         LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id
        WHERE v.id=$1 AND v.company_id=$2` +
        (agent ? ' AND v.assignee_id=$3' : ''), args);
    return r.rows[0] || null;
  } catch (e) {
    if (!missingSchema(e)) throw e;
    const r = await queryFn(
      `SELECT v.id,v.assignee_id,c.phone,u.name AS assignee_name
         FROM conversations v
         JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id
         LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id
        WHERE v.id=$1 AND v.company_id=$2` +
        (agent ? ' AND v.assignee_id=$3' : ''), args);
    return r.rows[0] ? {...r.rows[0], assignment_area: null,
      attention_mode: 'ai', attention_area: null, assignee_area: null} : null;
  }
}

// Agent takes the chat: AI pauses, human attends, area stays identified.
export async function takeoverConversation({companyId, conversationId, user},
  queryFn, deps = {}) {
  const conv = await loadConversation(queryFn, companyId, conversationId, user);
  if (!conv) return null;
  const area = conv.assignment_area || conv.attention_area || conv.assignee_area || null;
  const ai = await setAllAiPaused(
    {companyId, phone: conv.phone, paused: true, userId: user.id}, queryFn, deps);
  await setAttentionMode(queryFn, {companyId, conversationId,
    mode: 'human', area, userId: conv.assignee_id || user.id});
  return {conversation_id: conversationId, attention_mode: 'human',
    area, assignee_id: conv.assignee_id, assignee_name: conv.assignee_name,
    ai_paused: true, ...ai};
}

// Hand back to the AI: explicit reactivate only. Assignee/area stay for
// the label (🤖 <Empresa> IA · área detectada · asignado a X).
export async function releaseToAi({companyId, conversationId, user},
  queryFn, deps = {}) {
  const conv = await loadConversation(queryFn, companyId, conversationId, user);
  if (!conv) return null;
  const area = conv.assignment_area || conv.attention_area || conv.assignee_area || null;
  const ai = await setAllAiPaused(
    {companyId, phone: conv.phone, paused: false, userId: user.id}, queryFn, deps);
  await setAttentionMode(queryFn, {companyId, conversationId,
    mode: 'ai', area, userId: user.id});
  return {conversation_id: conversationId, attention_mode: 'ai',
    area, assignee_id: conv.assignee_id, assignee_name: conv.assignee_name,
    ai_paused: false, ...ai};
}

// A human reply is a takeover too (send paths call this; KNJ send also
// pauses atomically via pause_ai:true).
export async function markHumanReply({companyId, conversationId, userId},
  queryFn, deps = {}) {
  const user = {id: userId, role: 'owner'}; // visibility already checked by send route
  return takeoverConversation({companyId, conversationId, user}, queryFn, deps)
    .catch(() => null);
}

export function registerHumanTakeoverRoutes(app, {auth, query, asyncRoute, onRelease = null}) {
  const uuid = s => typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
  app.post('/api/conversations/:id/takeover', auth, asyncRoute(async (req, res) => {
    if (!uuid(req.params.id)) return res.sendStatus(400);
    const result = await takeoverConversation(
      {companyId: req.user.company_id, conversationId: req.params.id, user: req.user},
      query);
    if (!result) return res.sendStatus(404);
    res.json({ok: true, ...result});
  }));
  app.post('/api/conversations/:id/release-ai', auth, asyncRoute(async (req, res) => {
    if (!uuid(req.params.id)) return res.sendStatus(400);
    // Manual reactivation goes through the global rule (attend the
    // pending message, may transfer >=65% to an active area, visible
    // notice); releaseToAi remains the plain unpause fallback.
    const result = onRelease
      ? await onRelease(req)
      : await releaseToAi(
          {companyId: req.user.company_id, conversationId: req.params.id, user: req.user},
          query);
    if (!result) return res.sendStatus(404);
    if (result.reactivated === false && result.reason === 'closed') {
      return res.status(409).json({ok: false, error: 'La conversación está cerrada', ...result});
    }
    res.json({ok: true, ...result});
  }));
}
