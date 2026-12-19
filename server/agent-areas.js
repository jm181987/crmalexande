// Agent-area routing: each agent (role='agent') represents an area
// (Ventas, Soporte, Cobranzas, ...). Inbound conversations are classified
// against per-company keyword rules plus an optional bot signal; only a
// confident match is auto-assigned. Anything else stays in the general
// queue (unassigned) — never assigned at random. A confident (>=65%) area
// always gets a responsible: the area agent, else the least-loaded active
// agent, else owner/manager — never stuck in queue for a missing area load.
// ONLY areas the user created and left active in Configurar áreas for
// THIS company are valid routing targets (Barão and Zarko lists never
// mix). A bot/AI (KNJ, BuilderBot, Evolution, any provider) naming an
// unregistered or inactive area (e.g. «cosméticos» in Barão) never
// creates it and never assigns to it: the attempt is recorded as
// «área no registrada/inactiva: X», classification is re-evaluated
// against the valid areas, and with none >=65% the chat stays in the
// general queue with that reason. Bazar/Electrónicos assign only when
// created and active. The sector named by the attending bot's own reply
// overrides generic inbound keywords (comprar -> Ventas) only when it is
// one of those valid areas.
// Manual assignment always
// wins (assignment_manual). Everything is scoped by company_id and the
// feature degrades to a no-op until scripts/agent-area-routing.sql runs
// in the CRM Zarko database.

import {syncContactOpportunitySafe} from './contact-opportunity-sync.js';

export const AREA_MIN_CONFIDENCE = 0.65;

export const DEFAULT_AREA_RULES = [
  {area: 'Electrónicos', enabled: true, priority: 20, keywords: [
    'tv', 'televisor', 'televisores', 'smart tv', 'electronicos',
    'celular', 'celulares', 'notebook', 'computadora', 'auriculares',
    'parlante', 'parlantes', 'consola', 'playstation', 'xbox']},
  {area: 'Ventas', enabled: true, priority: 10, keywords: [
    'precio', 'precios', 'comprar', 'compra', 'cotizacion', 'presupuesto',
    'catalogo', 'quiero contratar', 'vendas', 'preco', 'comprar', 'orcamento',
    'price', 'buy', 'quote', 'catalog']},
  {area: 'Soporte', enabled: true, priority: 10, keywords: [
    'soporte', 'no funciona', 'error', 'problema', 'ayuda tecnica',
    'suporte', 'nao funciona', 'problema tecnico', 'support', 'not working',
    'broken', 'help']},
  {area: 'Cobranzas', enabled: true, priority: 10, keywords: [
    'factura', 'pago', 'pagar', 'deuda', 'cobranza', 'vencimiento',
    'fatura', 'pagamento', 'cobranca', 'boleto', 'invoice', 'payment',
    'billing', 'overdue']}
];

export const normalizeAreaText = value => String(value || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const areaKey = value => normalizeAreaText(value).replace(/\s+/g, '-');

export function cleanAreaName(value) {
  if (value === null || value === undefined || value === '') return null;
  const name = String(value).trim().replace(/\s+/g, ' ').slice(0, 60);
  return name || null;
}

export function cleanAreaList(value) {
  const raw = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(',') : [];
  const seen = new Set(), out = [];
  for (const item of raw) {
    const name = cleanAreaName(item);
    if (!name || seen.has(areaKey(name))) continue;
    seen.add(areaKey(name));
    out.push(name);
    if (out.length >= 8) break;
  }
  return out;
}

export function cleanKeywords(value) {
  const raw = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(/[,\n;]/) : [];
  const seen = new Set(), out = [];
  for (const item of raw) {
    const kw = String(item || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const key = normalizeAreaText(kw);
    if (!kw || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
    if (out.length >= 60) break;
  }
  return out;
}

// Extract an AI routing signal from any provider payload shape
// (KNJ routing:{area,confidence}, BuilderBot area/department/intent...).
// The AI that attends manages the event: sector + percentage travel with
// the message so the CRM can assign at >=65% or queue with a reason.
export function extractRoutingSignal(...sources) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const r = src.routing && typeof src.routing === 'object' ? src.routing : src;
    const area = cleanAreaName(r.area ?? r.department ?? r.sector ?? r.intent_area ??
      (typeof r.intent === 'string' && r.intent.length <= 60 ? r.intent : null));
    if (!area) continue;
    const rawConf = r.confidence ?? r.routing_confidence ?? r.intent_confidence ??
      r.percentage ?? r.percent ?? r.score;
    const confidence = rawConf === null || rawConf === undefined || rawConf === ''
      ? null : Number(rawConf);
    return {area, confidence: Number.isFinite(confidence) ? confidence : null};
  }
  return null;
}

const BOT_AREA_STOP = new Set(('para que te se con por donde cuando como quien ' +
  'a al el la los las un una unos unas de del en y e o u su tu mi es son va ' +
  'van pueda puede pueden ayudarte atenderte atender atendera atenderan ' +
  'pra com pelo pela pelos pelas do da dos das em no na nos nas ao aos ' +
  'the to for you your will can and or of in on').split(' '));

// The sector the attending bot names in its own reply mandates over
// generic inbound keywords ONLY when it is an active area the user
// created for this company. Naming a new/inactive sector (cosméticos,
// Librería, ...) never creates it: it is reported as rejected so the
// caller can record «área no registrada/inactiva: X» and re-evaluate
// against the valid areas.
export const activeAreaRules = (rules = []) => (rules || []).filter(
  r => r && r.enabled !== false && cleanAreaName(r.area ?? r.area_name));

export const activeAreaNames = (rules = []) => [...new Map(
  activeAreaRules(rules)
    .map(r => cleanAreaName(r.area ?? r.area_name))
    .map(name => [areaKey(name), name])).values()];

export const canonicalActiveArea = (value, rules = []) => {
  const name = cleanAreaName(value);
  if (!name) return null;
  return activeAreaNames(rules).find(n => areaKey(n) === areaKey(name)) || null;
};

// Valid areas = active rules the user created in Configurar áreas PLUS
// areas loaded on active agents (Usuarios -> área del agente, how Barão
// areas were created: «áreas creadas con el rango agentes»). An area
// only on an agent has no rule row, so rules-only validation silently
// made it invalid and nothing assigned. An explicitly inactive rule
// still wins: deactivating an area removes it even if an agent keeps it.
export function mergeAreaRules(rules = [], agents = []) {
  const inactive = new Set((rules || [])
    .filter(r => r && r.enabled === false)
    .map(r => areaKey(r.area ?? r.area_name)));
  const out = activeAreaRules(rules).map(r => ({...r,
    area: cleanAreaName(r.area ?? r.area_name)}));
  const seen = new Set(out.map(r => areaKey(r.area)));
  for (const agent of agents || []) {
    if (!agent || agent.is_active === false) continue;
    if (agent.role && agent.role !== 'agent') continue;
    const names = [agent.agent_area ?? agent.area,
      ...cleanAreaList(agent.agent_secondary_areas ?? agent.secondary_areas)];
    for (const name of names) {
      const area = cleanAreaName(name);
      if (!area || seen.has(areaKey(area)) || inactive.has(areaKey(area))) continue;
      seen.add(areaKey(area));
      out.push({area, keywords: [area], enabled: true, priority: 10,
        from_agent: true});
    }
  }
  return out;
}

export const rejectedAreaReason = area =>
  'área no registrada/inactiva: ' + cleanAreaName(area);

function botNamedAreaCandidate(botText = '', rules = []) {
  const raw = String(botText || '').trim();
  if (!raw) return null;
  const registered = activeAreaNames(rules);
  // 1) Explicit naming: sector/área/departamento/equipo/responsable de X,
  //    derivo/transfiero/paso/encamino ... a/al/con X (es/pt/en).
  const explicit =
    raw.match(/(?:sector|setor|area|área|departamento|department|equipo|equipe|team|responsable|responsável|responsavel)\s+(?:de|del|da|do|das|dos|of\s+)?\s*([\p{L}][\p{L}\p{N}-]*(?:\s+[\p{L}][\p{L}\p{N}-]*){0,2})/iu) ||
    raw.match(/(?:derivo|derivando|transfiero|transfiro|transferindo|paso|passo|encamino|encaminho|transfer(?:ring)? you|connect(?:ing)? you)[^.!?\n]{0,40}?(?:\ba\b|\bal\b|\bpara\b|\bcon\b|\bcom\b|\bto\b|\bwith\b)\s+(?:el\s+|la\s+|los\s+|las\s+|o\s+|a\s+|os\s+|as\s+|the\s+)?([\p{L}][\p{L}\p{N}-]*(?:\s+[\p{L}][\p{L}\p{N}-]*){0,2})/iu);
  if (explicit) {
    const words = explicit[1].trim().split(/\s+/);
    const kept = [];
    for (const word of words) {
      if (BOT_AREA_STOP.has(normalizeAreaText(word))) break;
      kept.push(word);
    }
    for (let n = kept.length; n >= 1; n--) {
      const candidate = kept.slice(0, n).join(' ');
      const match = registered.find(name => areaKey(name) === areaKey(candidate));
      if (match) return {area: match, valid: true};
    }
    if (kept.length && !['sector','setor','area','departamento','equipo',
        'equipe','responsable'].includes(normalizeAreaText(kept[0]))) {
      return {area: cleanAreaName(kept.join(' ')), valid: false};
    }
  }
  // 2) Any active company area named in the reply (last mention is
  //    the bot's final word on the sector).
  const haystack = ' ' + normalizeAreaText(raw) + ' ';
  let best = null;
  for (const name of registered) {
    const needle = ' ' + normalizeAreaText(name) + ' ';
    const at = haystack.lastIndexOf(needle);
    if (at >= 0 && (!best || at > best.at ||
        (at === best.at && name.length > best.name.length))) {
      best = {name, at};
    }
  }
  return best ? {area: best.name, valid: true} : null;
}

// Valid (active, user-created) area named by the bot, or null.
export function extractBotNamedArea(botText = '', rules = []) {
  const candidate = botNamedAreaCandidate(botText, rules);
  return candidate?.valid ? candidate.area : null;
}

// Area the bot tried to transfer to that is NOT active/registered in
// this company, or null. Never creates or assigns it.
export function extractRejectedBotArea(botText = '', rules = []) {
  const candidate = botNamedAreaCandidate(botText, rules);
  return candidate && !candidate.valid ? candidate.area : null;
}

// Pure classifier. rules: [{area, keywords, enabled, priority}].
// signal: optional bot hint {area, confidence} (KNJ webhook metadata).
// botText: the attending bot's reply; the sector it names mandates over
// generic inbound keywords. Returns {area, confidence, matched, source}.
export function classifyConversation({text = '', rules = [], signal = null, botText = ''} = {}) {
  const validRules = activeAreaRules(rules);
  const haystack = ' ' + normalizeAreaText(text) + ' ';
  const scored = [];
  for (const rule of validRules) {
    const area = cleanAreaName(rule.area ?? rule.area_name);
    if (!area) continue;
    const matched = [];
    let score = 0;
    // The area name itself always counts: a customer asking for «bazar»
    // must route to the Bazar area even when its rule has no keywords
    // loaded (the usual case for user-created areas).
    const areaNeedle = normalizeAreaText(area);
    if (areaNeedle && haystack.includes(' ' + areaNeedle + ' ')) {
      matched.push(area); score += 2;
    }
    for (const keyword of cleanKeywords(rule.keywords)) {
      const needle = normalizeAreaText(keyword);
      if (!needle || needle === areaNeedle) continue;
      if (haystack.includes(' ' + needle + ' ') ||
          (needle.length >= 5 && haystack.includes(needle))) {
        matched.push(keyword);
        score += needle.includes(' ') ? 2 : 1;
      }
    }
    if (score > 0) scored.push({area, score, matched,
      priority: Number(rule.priority) || 0});
  }
  scored.sort((a, b) => b.score - a.score || b.priority - a.priority ||
    a.area.localeCompare(b.area));

  let best = null;
  if (scored.length) {
    const [top, second] = scored;
    const ambiguity = second ? second.score / top.score : 0;
    const confidence = Math.min(0.97,
      0.58 + 0.14 * Math.min(top.score, 3) - 0.18 * ambiguity);
    best = {area: top.area, confidence: Number(confidence.toFixed(3)),
      matched: top.matched, source: 'keywords'};
  }

  const signalArea = cleanAreaName(signal?.area);
  const rawConf = signal?.confidence === null || signal?.confidence === undefined ||
    signal?.confidence === '' ? NaN : Number(signal.confidence);
  const signalConfidence = Number.isFinite(rawConf)
    ? Math.min(0.99, Math.max(0, rawConf > 1 ? rawConf / 100 : rawConf)) : 0.8;
  // Invalid transfer attempts (unregistered/inactive in THIS company)
  // are recorded and ignored, never created: classification falls back
  // to the valid areas (keywords below) or to the general queue.
  const rejected = [];
  const noteRejected = name => {
    if (name && !rejected.some(r => areaKey(r) === areaKey(name))) {
      rejected.push(name);
    }
  };
  noteRejected(extractRejectedBotArea(botText, validRules));
  const validSignalArea = signalArea
    ? canonicalActiveArea(signalArea, validRules) : null;
  if (signalArea && !validSignalArea) noteRejected(signalArea);
  const withRejected = decision => {
    if (!rejected.length) return decision;
    const rejected_area = rejected[0];
    const rejected_reason = rejectedAreaReason(rejected_area);
    if (!decision) {
      return {area: rejected_area, confidence: 0, matched: [],
        source: 'rejected_area', rejected_area, rejected_reason,
        detail: rejected_reason};
    }
    return {...decision, rejected_area, rejected_reason};
  };
  // The bot-named sector mandates over generic keywords (comprar ->
  // Ventas must not bury the Bazar the bot already named) when Bazar is
  // an active area created by the user in this company.
  const botArea = extractBotNamedArea(botText, validRules);
  if (botArea) {
    const sameSignal = validSignalArea &&
      areaKey(validSignalArea) === areaKey(botArea);
    return withRejected({area: botArea,
      confidence: sameSignal && Number.isFinite(rawConf) && signalConfidence >= AREA_MIN_CONFIDENCE
        ? signalConfidence : 0.9,
      matched: [], source: 'bot_reply',
      detail: 'respuesta del bot nombra el sector ' + botArea});
  }
  if (validSignalArea) {
    // A bot routing signal likewise mandates its area over keywords when
    // that area is active/registered; its own confidence still decides
    // >=65% vs queue-with-reason.
    if (best && areaKey(best.area) === areaKey(validSignalArea)) {
      best = {area: best.area,
        confidence: Math.max(best.confidence, signalConfidence),
        matched: best.matched, source: 'keywords+bot'};
    } else {
      best = {area: validSignalArea, confidence: signalConfidence,
        matched: [], source: 'bot'};
    }
  }
  return withRejected(best);
}

// Primary-area agents first, then secondary; least open conversations wins,
// name/id break ties deterministically. Only agents of the same company are
// ever passed in (the query filters by company_id).
export function chooseAreaAgent(agents = [], area) {
  const key = areaKey(area);
  if (!key) return null;
  const candidates = (agents || []).filter(a => a && a.role === 'agent' &&
    a.is_active !== false).map(a => {
    const primary = areaKey(a.agent_area || a.area) === key;
    const secondary = cleanAreaList(a.agent_secondary_areas || a.secondary_areas)
      .some(name => areaKey(name) === key);
    return primary || secondary
      ? {...a, _rank: primary ? 0 : 1,
         _load: Number(a.open_conversations ?? a.open_count) || 0}
      : null;
  }).filter(Boolean);
  candidates.sort((a, b) => a._rank - b._rank || a._load - b._load ||
    String(a.name || '').localeCompare(String(b.name || '')) ||
    String(a.id).localeCompare(String(b.id)));
  return candidates[0] || null;
}

// Fallback responsible when no active agent has the detected area loaded:
// least-loaded active agent of the company; with no agents at all, the
// owner (then manager), least loaded. Never another company's user — the
// query filters by company_id and this only sees that company's rows.
export function chooseFallbackResponsible(users = []) {
  const active = (users || []).filter(u => u && u.is_active !== false)
    .map(u => ({...u, _load: Number(u.open_conversations ?? u.open_count) || 0}));
  const byLoad = (a, b) => a._load - b._load ||
    String(a.name || '').localeCompare(String(b.name || '')) ||
    String(a.id).localeCompare(String(b.id));
  const agents = active.filter(u => u.role === 'agent').sort(byLoad);
  if (agents.length) return agents[0];
  const owners = active.filter(u => u.role === 'owner').sort(byLoad);
  if (owners.length) return owners[0];
  return active.filter(u => u.role === 'manager').sort(byLoad)[0] || null;
}

// --- Client-facing derivation identity -------------------------------------
// When the attending AI (KNJ, BuilderBot/Sistema IA 2 or Plataforma/
// Evolution) derives a chat to the responsible agent, the client must be
// told who continues the attention: the agent's real name + the area, e.g.
// «Te derivo con Ana, de Bazar, que continúa tu atención». The bot reply
// itself is generated outside the CRM and already sent when its webhook
// arrives, so the CRM sends this as one short follow-up on the same
// channel (never editing history, never claiming the bot said it). With
// no assigned agent — or only a generic placeholder name — nothing is
// sent: a name is never invented. The notice never says the transfer is
// impossible; the assignment already happened in the CRM.
const GENERIC_AGENT_NAMES = new Set(('agente agent responsable responsavel ' +
  'humano human equipo equipe team operador operator asistente assistant ' +
  'atencion atendimento ventas vendas soporte suporte cliente customer ' +
  'usuario user admin administrador owner manager gerente').split(' '));

// Real first name of the responsible, or null for empty/generic names.
export function agentDisplayName(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean || /[\[\]{}<>]/.test(clean)) return null;
  const first = clean.split(' ')[0].replace(/[.,;:]+$/, '');
  if (first.length < 2 || GENERIC_AGENT_NAMES.has(normalizeAreaText(clean)) ||
      GENERIC_AGENT_NAMES.has(normalizeAreaText(first))) return null;
  return first;
}

export function derivationMessage(agentName, area) {
  const name = agentDisplayName(agentName);
  const sector = cleanAreaName(area);
  if (!name || !sector || normalizeAreaText(name) === normalizeAreaText(sector)) {
    return null;
  }
  return 'Te derivo con ' + name + ', de ' + sector +
    ', que continúa tu atención.';
}

// True when the bot reply already tells the client the agent + area, so
// the CRM must not repeat it with a second message.
export function botReplyNamesAgent(botText, agentName, area) {
  const name = agentDisplayName(agentName);
  const sector = cleanAreaName(area);
  if (!name || !sector) return false;
  const haystack = ' ' + normalizeAreaText(botText) + ' ';
  return haystack.includes(' ' + normalizeAreaText(name) + ' ') &&
    haystack.includes(' ' + normalizeAreaText(sector) + ' ');
}

const DERIVATION_INTENT =
  /\b(derivo|derivando|transfiero|transfiro|transferindo|encamino|encaminho|sector|setor|area|departamento|responsable|responsavel|te paso|te passo|te conecto|continua tu atencion|continua seu atendimento|transfer(?:ring)? you|connect(?:ing)? you)\b/;

export const botReplyDerives = botText =>
  DERIVATION_INTENT.test(normalizeAreaText(botText)) ||
  Boolean(extractBotNamedArea(botText, []));

// Short signature for a human reply after takeover: «— Ana». Skipped when
// the agent already signed/introduced themselves or the body is media.
export function signHumanMessage(body, agentName) {
  const text = String(body || '').trim();
  const name = agentDisplayName(agentName);
  if (!text || !name || text.includes('[CRM_MEDIA:')) return text;
  const normalized = normalizeAreaText(text);
  const key = normalizeAreaText(name);
  if (normalized.endsWith(key) &&
      /(—|-|soy|sou)\s*[\p{L}]+$/iu.test(text)) return text;
  if (normalized.startsWith('soy ' + key + ' ') ||
      normalized.startsWith('sou ' + key + ' ') ||
      normalized === 'soy ' + key || normalized === 'sou ' + key) return text;
  if (normalized.startsWith(key + ' ') && /^[\p{L}]+:/u.test(text)) return text;
  return text + '\n— ' + name;
}

// Send the derivation notice once per responsible+area, on the attending
// channel (send callback supplied by each provider). Only for a live bot
// reply: a confident (>=65%) assignment that just changed, a bot reply
// that itself derives, or a just-assigned chat whose bot reply is the
// first client-facing answer. History imports/reroutes never call this,
// so old chats are not spammed. Human attention, an already-named agent,
// an exact notice already in the thread, a human-send echo and an opted
// -out contact all skip. Never throws: ingestion must not break.
export async function maybeSendDerivationNotice(
  {companyId, conversationId, routing = null, botText = '', send,
   now = new Date()} = {}, queryFn) {
  try {
    if (typeof send !== 'function' || !companyId || !conversationId) {
      return {sent: false, reason: 'no_channel'};
    }
    let row = null;
    try {
      const r = await queryFn(
        `SELECT v.assignee_id,v.assignment_area,v.assignment_confidence,
                v.assignment_source,v.assignment_updated_at,v.attention_mode,
                v.contact_id,u.name AS assignee_name
           FROM conversations v
           LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id
          WHERE v.id=$1 AND v.company_id=$2`,
        [conversationId, companyId]);
      row = r.rows[0] || null;
    } catch (e) {
      if (!missingSchema(e)) throw e;
      // Older schema (human-takeover/area SQL pending): fall back to the
      // routing decision alone; no assignment columns means no notice.
      if (!routing?.routed) return {sent: false, reason: 'sql_pending'};
      row = {assignee_id: routing.agent_id, assignment_area: routing.area,
        assignment_confidence: routing.confidence,
        assignment_source: routing.source, assignee_name: routing.agent_name,
        attention_mode: 'ai', assignment_updated_at: null, contact_id: null};
    }
    if (!row) return {sent: false, reason: 'not_found'};
    // Never announce a transfer to an area that is not active/created
    // in this company (stale assignment from before the rule, or an
    // area deactivated/deleted after assignment).
    try {
      const [valid, agentAreas] = await Promise.all([
        queryFn(`SELECT area_name,enabled FROM public.crm_agent_area_rules
          WHERE company_id=$1`, [companyId]),
        queryFn(`SELECT agent_area,agent_secondary_areas FROM users
          WHERE company_id=$1 AND role='agent' AND is_active=true`,
          [companyId]).catch(() => ({rows: []}))]);
      const validNames = mergeAreaRules(
        valid.rows.map(r => ({area: r.area_name, enabled: r.enabled})),
        agentAreas.rows);
      const areaToCheck = row.assignment_area || routing?.area || null;
      if (areaToCheck && !validNames.some(r =>
          areaKey(r.area) === areaKey(areaToCheck))) {
        return {sent: false, reason: 'area_not_registered',
          rejected_area: areaToCheck,
          rejected_reason: rejectedAreaReason(areaToCheck)};
      }
    } catch (e) {
      if (!missingSchema(e)) throw e;
    }
    const agentName = row.assignee_name ||
      (routing?.routed && String(routing.agent_id) === String(row.assignee_id)
        ? routing.agent_name : null);
    const area = row.assignment_area || routing?.area || null;
    const text = derivationMessage(agentName, area);
    if (!row.assignee_id || !text) return {sent: false, reason: 'no_agent'};
    const confidence = row.assignment_confidence ?? routing?.confidence;
    if (confidence === null || confidence === undefined ||
        Number(confidence) < AREA_MIN_CONFIDENCE) {
      return {sent: false, reason: 'below_threshold'};
    }
    if (row.attention_mode === 'human') {
      return {sent: false, reason: 'human_attention'};
    }
    if (botReplyNamesAgent(botText, agentName, area)) {
      return {sent: false, reason: 'already_named'};
    }
    const assignedAt = row.assignment_updated_at
      ? new Date(row.assignment_updated_at).getTime() : NaN;
    const fresh = Number.isFinite(assignedAt) &&
      Math.abs(now.getTime() - assignedAt) <= 30 * 60000;
    if (!(routing?.routed && routing.changed) && !botReplyDerives(botText) &&
        !fresh) {
      return {sent: false, reason: 'stale_assignment'};
    }
    // A CRM human send echoed back by the provider is not a bot reply.
    const echoText = String(botText || '').trim();
    if (echoText) {
      const echo = await queryFn(
        `SELECT m.id FROM messages m
           JOIN conversations v ON v.id=m.conversation_id AND v.company_id=$2
          WHERE m.conversation_id=$1 AND m.direction='outbound'
            AND m.sender_id IS NOT NULL AND m.body=$3
            AND m.created_at >= now() - interval '10 minutes' LIMIT 1`,
        [conversationId, companyId, echoText]).catch(() => ({rowCount: 0}));
      if (echo.rowCount) return {sent: false, reason: 'human_echo'};
    }
    const already = await queryFn(
      `SELECT m.id FROM messages m
         JOIN conversations v ON v.id=m.conversation_id AND v.company_id=$2
        WHERE m.conversation_id=$1 AND m.direction='outbound' AND m.body=$3
        LIMIT 1`,
      [conversationId, companyId, text]);
    if (already.rowCount) return {sent: false, reason: 'already_sent'};
    if (row.contact_id) {
      const consent = await queryFn(
        `SELECT opted_in FROM crm_contact_consents
          WHERE company_id=$1 AND contact_id=$2 AND channel='whatsapp'`,
        [companyId, row.contact_id]).catch(() => ({rows: []}));
      if (consent.rows[0]?.opted_in === false) {
        return {sent: false, reason: 'opted_out'};
      }
    }
    await send(text);
    return {sent: true, text, agent_name: agentDisplayName(agentName), area};
  } catch (error) {
    console.warn('[agent-area] derivation notice skipped:',
      error?.code || error?.message);
    return {sent: false, reason: 'send_failed'};
  }
}

const missingSchema = error => ['42P01', '42703'].includes(error?.code);

// Route one conversation after an inbound message. Never throws for a
// missing schema (SQL not applied yet) and never overrides a manual
// assignment. Returns a small decision record for logging/tests.
async function loadAreaRouting(companyId, queryFn) {
  const settings = await queryFn(
    'SELECT enabled,min_confidence FROM public.crm_agent_area_settings WHERE company_id=$1',
    [companyId]);
  const [rules, agents] = await Promise.all([
    queryFn(
      `SELECT area_name AS area,keywords,enabled,priority
         FROM public.crm_agent_area_rules
        WHERE company_id=$1 ORDER BY priority DESC,area_name`,
      [companyId]),
    queryFn(
      `SELECT u.id,u.name,u.role,u.is_active,u.agent_area,u.agent_secondary_areas,
              count(v.id) FILTER (WHERE v.status='open')::int AS open_conversations
         FROM users u
         LEFT JOIN conversations v
           ON v.assignee_id=u.id AND v.company_id=u.company_id
        WHERE u.company_id=$1 AND u.role IN ('agent','owner','manager') AND u.is_active=true
        GROUP BY u.id,u.name,u.role,u.is_active,u.agent_area,u.agent_secondary_areas`,
      [companyId])
  ]);
  return {enabled: settings.rows[0]?.enabled === true,
    // Confirmed rule: >=65% passes to the corresponding responsible.
    // A stale/configured DB value must never move this threshold.
    minConfidence: AREA_MIN_CONFIDENCE,
    // Valid routing targets: only active areas created by the user in
    // this company. Inactive rows stay visible in allRules so a bot
    // attempt against them is rejected, never reactivated/created.
    rules: mergeAreaRules(rules.rows, agents.rows), allRules: rules.rows,
    agents: agents.rows};
}

export async function routeConversationByArea(
  {companyId, conversationId, text = '', signal = null, botText = ''}, queryFn, preloaded = null) {
  try {
    const routing = preloaded || await loadAreaRouting(companyId, queryFn);
    const minConfidence = AREA_MIN_CONFIDENCE;

    const conv = await queryFn(
      `SELECT id,contact_id,assignee_id,assignment_area,assignment_source,
              assignment_manual
         FROM conversations WHERE id=$1 AND company_id=$2`,
      [conversationId, companyId]);
    if (!conv.rowCount) return {routed: false, reason: 'not_found'};
    const current = conv.rows[0];
    if (current.assignment_manual) return {routed: false, reason: 'manual'};

    // Classify with a little context: the last few inbound messages.
    let context = String(text || '');
    try {
      const recent = await queryFn(
        `SELECT body FROM messages WHERE conversation_id=$1 AND direction='inbound'
          ORDER BY created_at DESC,id DESC LIMIT 5`, [conversationId]);
      const bodies = recent.rows.map(r => r.body).reverse().filter(Boolean);
      if (bodies.length) context = bodies.join('\n');
    } catch { /* latest text alone is enough */ }

    // A new message that clearly states a different need reclassifies the
    // chat; a vague follow-up falls back to recent context and keeps the
    // current responsible. Manual assignment was already excluded above.
    const latestDecision = classifyConversation(
      {text, rules: routing.rules, signal, botText});
    const decision = latestDecision && latestDecision.confidence >= minConfidence
      ? latestDecision
      : classifyConversation({text: context, rules: routing.rules, signal, botText});
    const confident = decision && decision.confidence >= minConfidence &&
      !decision.rejected_area ||
      (decision && decision.confidence >= minConfidence &&
       areaKey(decision.area) !== areaKey(decision.rejected_area));
    const rejectedNote = decision?.rejected_reason
      ? ' · ' + decision.rejected_reason + ' (ignorada)' : '';
    const decisionReason = decision && !decision.rejected_area ||
        (decision?.rejected_area &&
         areaKey(decision.area) !== areaKey(decision.rejected_area))
      ? (decision.detail
          ? 'Área ' + decision.area + ' · ' + decision.detail
          : decision.matched?.length
            ? 'Área ' + decision.area + ' · ' + decision.matched.join(', ')
            : 'Área ' + decision.area + ' · señal del bot') + rejectedNote
      : decision?.rejected_reason || 'Sin área clara';

    if (!routing.enabled) {
      // Diagnosis must not vanish: the bot may calculate 92% while CRM
      // automatic assignment is off. Record area/confidence/reason on an
      // unassigned chat so owner/admin sees exactly why assignee is null.
      if (!current.assignee_id || current.assignment_source === 'round_robin') {
        const source = confident ? 'area_unassigned' : 'general_queue';
        const reason = confident
          ? decisionReason + ' · asignación automática desactivada'
          : decisionReason + ' · asignación automática desactivada · cola general';
        await queryFn(
          `UPDATE conversations
              SET assignee_id=NULL,assignment_area=$3,assignment_source=$4,
                  assignment_reason=$5,assignment_confidence=$6,
                  assignment_updated_at=now(),updated_at=now()
            WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
          [conversationId, companyId, confident ? decision.area : null,
           source, reason, decision?.confidence ?? null]);
        if (current.assignment_area !== (confident ? decision.area : null) ||
            current.assignee_id) {
          await recordEvent(queryFn, companyId, conversationId, null,
            confident ? decision.area : null, source, reason,
            decision?.confidence ?? null);
        }
      }
      return {routed: false, reason: 'disabled', decision};
    }

    if (!confident) {
      // No confident VALID area: general queue. A rejected bot attempt
      // (unregistered/inactive area) is the visible reason. Only undo
      // automatic picks: round-robin, or an automatic assignment to an
      // area that is no longer active/registered in this company. An
      // existing human-chosen owner is never silently removed, and a
      // previously routed conversation keeps its agent on vague
      // follow-ups while its area stays valid.
      const queueReason = decision?.rejected_reason
        ? decision.rejected_reason + ' · cola general'
        : decision && decision.confidence > 0
          ? 'Coincidencia ' + Math.round(decision.confidence * 100) + '% < 65%: cola general'
          : 'Sin área clara: cola general';
      const validKeys = new Set(activeAreaNames(routing.rules).map(areaKey));
      const staleInvalidArea = current.assignee_id &&
        ['area', 'area_fallback'].includes(current.assignment_source) &&
        current.assignment_area &&
        !validKeys.has(areaKey(current.assignment_area));
      if ((current.assignment_source === 'round_robin' && current.assignee_id) ||
          staleInvalidArea) {
        await queryFn(
          `UPDATE conversations
              SET assignee_id=NULL,assignment_area=NULL,
                  assignment_source='general_queue',
                  assignment_reason=$3,assignment_confidence=$4,
                  assignment_updated_at=now(),updated_at=now()
            WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
          [conversationId, companyId, queueReason,
           decision?.rejected_area ? null : decision?.confidence ?? null]);
        await recordEvent(queryFn, companyId, conversationId, null, null,
          'general_queue', queueReason,
          decision?.rejected_area ? null : decision?.confidence ?? null);
        return {routed: false, reason: 'general_queue', decision,
          ...(decision?.rejected_area
            ? {rejected_area: decision.rejected_area,
               rejected_reason: decision.rejected_reason} : {})};
      }
      if (!current.assignee_id &&
          [null, undefined, 'general_queue', 'area_unassigned'].includes(current.assignment_source)) {
        await queryFn(
          `UPDATE conversations
              SET assignment_area=NULL,assignment_source='general_queue',
                  assignment_reason=$3,assignment_confidence=$4,
                  assignment_updated_at=now(),updated_at=now()
            WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
          [conversationId, companyId, queueReason,
           decision?.rejected_area ? null : decision?.confidence ?? null]);
        if (decision?.rejected_area &&
            current.assignment_reason !== queueReason) {
          await recordEvent(queryFn, companyId, conversationId, null, null,
            'general_queue', queueReason, null);
        }
      }
      return {routed: false, reason: 'general_queue', decision,
        ...(decision?.rejected_area
          ? {rejected_area: decision.rejected_area,
             rejected_reason: decision.rejected_reason} : {})};
    }

    // Confident area is guaranteed active/registered in this company
    // by classifyConversation; it is NEVER created here. (Defensive:
    // a preloaded/foreign decision naming an invalid area queues with
    // the rejected reason instead of assigning or creating it.)
    if (!canonicalActiveArea(decision.area, routing.rules)) {
      const queueReason = rejectedAreaReason(decision.area) + ' · cola general';
      if (!current.assignee_id || current.assignment_source === 'round_robin') {
        await queryFn(
          `UPDATE conversations
              SET assignee_id=NULL,assignment_area=NULL,
                  assignment_source='general_queue',
                  assignment_reason=$3,assignment_confidence=NULL,
                  assignment_updated_at=now(),updated_at=now()
            WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
          [conversationId, companyId, queueReason]);
        await recordEvent(queryFn, companyId, conversationId, null, null,
          'general_queue', queueReason, null);
      }
      return {routed: false, reason: 'general_queue', decision,
        rejected_area: decision.area,
        rejected_reason: rejectedAreaReason(decision.area)};
    }
    let agent = chooseAreaAgent(routing.agents, decision.area);
    let fallback = false;
    // Stability: re-running routing (history import, vague follow-up) must
    // not bounce a chat between agents of the same area by load alone.
    if (agent && current.assignment_source === 'area' && current.assignee_id &&
        areaKey(current.assignment_area) === areaKey(decision.area)) {
      const currentAgent = routing.agents.find(a =>
        String(a.id) === String(current.assignee_id) &&
        chooseAreaAgent([a], decision.area));
      if (currentAgent) agent = currentAgent;
    }
    if (!agent) {
      // >=65% is never stuck in queue just because nobody has this area
      // loaded: least-loaded active agent takes it, else owner/manager.
      // A previous fallback responsible for the same area stays (no bounce
      // by load); loading the area on an agent + saving reassigns it there.
      const currentFallback = current.assignment_source === 'area_fallback' &&
        current.assignee_id &&
        areaKey(current.assignment_area) === areaKey(decision.area)
        ? routing.agents.find(a => String(a.id) === String(current.assignee_id))
        : null;
      agent = currentFallback || chooseFallbackResponsible(routing.agents);
      fallback = Boolean(agent);
    }
    const pct = Math.round(decision.confidence * 100) + '%';
    const reason = (fallback
      ? decision.area + ' ' + pct + ' · sin agente del área, asignado a ' +
        (agent.name || 'responsable') + ' por disponibilidad'
      : decision.detail
        ? 'Área ' + decision.area + ' · ' + pct + ' · ' + decision.detail
        : decision.matched.length
          ? 'Área ' + decision.area + ' · ' + decision.matched.join(', ')
          : 'Área ' + decision.area + ' · señal del bot') + rejectedNote;
    if (!agent) {
      // Only when the company has no active agent/owner/manager at all.
      const clear = ['round_robin', 'area', 'area_fallback', 'area_unassigned',
        null, undefined].includes(current.assignment_source);
      const queueReason = reason + ' · sin responsable activo en la empresa';
      await queryFn(
        `UPDATE conversations
            SET assignee_id=CASE WHEN $5 THEN NULL ELSE assignee_id END,
                assignment_area=$3,assignment_source='area_unassigned',
                assignment_reason=$4,assignment_confidence=$6,
                assignment_updated_at=now(),updated_at=now()
          WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
        [conversationId, companyId, decision.area, queueReason, clear,
         decision.confidence]);
      if (current.assignment_area !== decision.area || current.assignee_id) {
        await recordEvent(queryFn, companyId, conversationId, null,
          decision.area, 'area_unassigned', queueReason, decision.confidence);
      }
      return {routed: false, reason: 'no_agent', decision};
    }

    const source = fallback ? 'area_fallback' : 'area';
    const changed = String(current.assignee_id || '') !== String(agent.id) ||
      current.assignment_area !== decision.area ||
      current.assignment_source !== source;
    await queryFn(
      `UPDATE conversations
          SET assignee_id=$3,assignment_area=$4,assignment_source=$7,
              assignment_reason=$5,assignment_confidence=$6,
              assignment_updated_at=now(),updated_at=now()
        WHERE id=$1 AND company_id=$2 AND assignment_manual=false`,
      [conversationId, companyId, agent.id, decision.area, reason,
       decision.confidence, source]);
    await queryFn(
      'UPDATE contacts SET owner_id=COALESCE(owner_id,$2) WHERE id=$1 AND company_id=$3',
      [current.contact_id, agent.id, companyId]).catch(() => {});
    if (changed) {
      agent.open_conversations = (Number(agent.open_conversations) || 0) + 1;
      await recordEvent(queryFn, companyId, conversationId, agent.id,
        decision.area, fallback ? 'area_fallback' : decision.source,
        reason, decision.confidence);
    }
    return {routed: true, agent_id: agent.id, agent_name: agent.name,
      ...(decision.rejected_area
        ? {rejected_area: decision.rejected_area,
           rejected_reason: decision.rejected_reason} : {}),
      agent_display_name: agentDisplayName(agent.name),
      derivation_message: derivationMessage(agent.name, decision.area),
      area: decision.area, confidence: decision.confidence, reason,
      fallback, source, changed};
  } catch (error) {
    if (missingSchema(error)) return {routed: false, reason: 'sql_pending'};
    throw error;
  }
}

async function recordEvent(queryFn, companyId, conversationId, assigneeId,
  area, source, reason, confidence) {
  try {
    await queryFn(
      `INSERT INTO public.crm_assignment_events
         (company_id,conversation_id,assignee_id,area,source,reason,confidence)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [companyId, conversationId, assigneeId, area, source, reason, confidence]);
  } catch { /* audit table optional until the SQL runs */ }
}

// Route many imported conversations with one settings/rules/agents load:
// history import must classify every chat without a query fan-out or any
// extra external requests. Items: [{conversationId, text, signal}].
export async function routeConversationsByArea(companyId, items, queryFn) {
  const unique = [...new Map((items || []).filter(i => i?.conversationId)
    .map(i => [String(i.conversationId), i])).values()];
  if (!unique.length) return {assigned: 0, general_queue: 0, no_agent: 0, skipped: 0};
  let routing;
  try { routing = await loadAreaRouting(companyId, queryFn); }
  catch (error) {
    if (missingSchema(error)) {
      // Areas SQL pending must not stop Contactos/Oportunidades syncing.
      for (const item of unique) {
        await syncContactOpportunitySafe(
          {companyId, conversationId: item.conversationId}, queryFn);
      }
      return {assigned: 0, general_queue: 0, no_agent: 0, skipped: unique.length};
    }
    throw error;
  }
  const summary = {assigned: 0, general_queue: 0, no_agent: 0, skipped: 0};
  for (const item of unique) {
    const result = await routeInboundByArea(
      {companyId, conversationId: item.conversationId,
       text: item.text || '', signal: item.signal || null,
       botText: item.botText || ''}, queryFn, routing);
    if (result.routed) summary.assigned++;
    else if (result.reason === 'general_queue') summary.general_queue++;
    else if (result.reason === 'no_agent' || result.reason === 'disabled') summary.no_agent++;
    else summary.skipped++;
  }
  return summary;
}

// Fire-and-forget wrapper for webhook paths: routing must never break
// message ingestion for any provider.
export function routeInboundByArea(args, queryFn, preloaded = null) {
  return routeConversationByArea(args, queryFn, preloaded).then(async result => {
    // Every arriving/assigned chat also updates Contactos (responsible,
    // area, latest activity) and its single open opportunity, whatever
    // the routing outcome (assigned, queued, manual, areas SQL pending).
    const sync = await syncContactOpportunitySafe(
      {companyId: args.companyId, conversationId: args.conversationId}, queryFn);
    if (sync) result = {...result, contact_opportunity: sync};
    if (!result.routed && ['disabled', 'no_agent', 'sql_pending'].includes(result.reason)) {
      console.warn('[agent-area] calculated but not assigned:', {
        company_id: args.companyId, conversation_id: args.conversationId,
        reason: result.reason, area: result.decision?.area || null,
        confidence: result.decision?.confidence ?? null});
    }
    return result;
  }).catch(async error => {
    console.warn('[agent-area] routing skipped:', error?.code || error?.message);
    await syncContactOpportunitySafe(
      {companyId: args.companyId, conversationId: args.conversationId}, queryFn);
    return {routed: false, reason: 'error'};
  });
}

export async function readAgentAreaConfig(companyId, queryFn) {
  try {
    const [settings, rules, agents] = await Promise.all([
      queryFn('SELECT enabled,min_confidence FROM public.crm_agent_area_settings WHERE company_id=$1',
        [companyId]),
      queryFn(`SELECT area_name AS area,keywords,enabled,priority
                 FROM public.crm_agent_area_rules WHERE company_id=$1
                ORDER BY priority DESC,area_name`, [companyId]),
      queryFn(`SELECT id,name,role,agent_area,agent_secondary_areas
                 FROM users WHERE company_id=$1 AND role='agent' AND is_active=true
                ORDER BY name`, [companyId])
    ]);
    return {sql_ready: true,
      enabled: settings.rows[0]?.enabled === true,
      min_confidence: AREA_MIN_CONFIDENCE,
      rules: rules.rows.length ? rules.rows : DEFAULT_AREA_RULES,
      rules_saved: rules.rows.length > 0,
      agents: agents.rows};
  } catch (error) {
    if (!missingSchema(error)) throw error;
    return {sql_ready: false, enabled: false, min_confidence: AREA_MIN_CONFIDENCE,
      rules: DEFAULT_AREA_RULES, rules_saved: false, agents: []};
  }
}

export function validateAgentAreaConfig(body) {
  if (!body || typeof body !== 'object') return {error: 'Invalid config'};
  const enabled = body.enabled === true;
  // Fixed by product rule; ignore stale clients trying another threshold.
  const min = AREA_MIN_CONFIDENCE;
  const rulesIn = Array.isArray(body.rules) ? body.rules : [];
  if (rulesIn.length > 30) return {error: 'Too many areas'};
  const seen = new Set(), rules = [];
  for (const rule of rulesIn) {
    const area = cleanAreaName(rule?.area);
    if (!area) continue;
    if (seen.has(areaKey(area))) return {error: 'Duplicate area: ' + area};
    seen.add(areaKey(area));
    rules.push({area, keywords: cleanKeywords(rule.keywords),
      enabled: rule.enabled !== false,
      priority: Math.max(0, Math.min(100, Number(rule.priority) || 0))});
  }
  const agentsIn = Array.isArray(body.agents) ? body.agents : [];
  if (agentsIn.length > 200) return {error: 'Too many agents'};
  // Agent areas must be one of this company's areas (the rules above):
  // normalize casing/accents to the registered name and reject free text
  // that matches no existing area, so a typo can never orphan an agent.
  const canonical = new Map(rules.map(r => [areaKey(r.area), r.area]));
  const resolve = value => {
    const name = cleanAreaName(value);
    if (!name) return {area: null};
    const match = canonical.get(areaKey(name));
    return match ? {area: match} : {error: name};
  };
  const agents = [];
  for (const a of agentsIn.filter(x => x && typeof x.id === 'string')) {
    const primary = resolve(a.area ?? a.agent_area);
    if (primary.error) return {error: 'Area not registered for this company: ' + primary.error};
    const secondary = [];
    for (const name of cleanAreaList(a.secondary_areas ?? a.agent_secondary_areas)) {
      const r = resolve(name);
      if (r.error) return {error: 'Area not registered for this company: ' + r.error};
      if (r.area && areaKey(r.area) !== areaKey(primary.area)) secondary.push(r.area);
    }
    agents.push({id: a.id, area: primary.area, secondary_areas: secondary});
  }
  return {enabled, min_confidence: min, rules, agents};
}


// After enabling assignment or loading an agent's area, chats that were
// already calculated but left queued must take their responsible without
// waiting for another customer message or a manual history sync.
export async function rerouteQueuedAreaConversations(companyId, queryFn) {
  // Existing queue for an area (pre-fallback area_unassigned chats) and
  // provisional fallback assignments: after loading the area on an agent
  // and saving, these move to that agent. The latest bot reply is fed
  // back in so a sector it named (Bazar) beats the stored generic area.
  const queued = await queryFn(
    `SELECT v.id,v.assignment_area,v.assignment_confidence,
            (SELECT m.body FROM messages m
              WHERE m.conversation_id=v.id AND m.direction='inbound'
              ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS latest_body,
            (SELECT m.body FROM messages m
              WHERE m.conversation_id=v.id AND m.direction='outbound'
                AND m.sender_id IS NULL
              ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS latest_bot_body
       FROM conversations v
      WHERE v.company_id=$1 AND v.assignment_manual=false
        AND ((v.assignee_id IS NULL AND
              (v.assignment_source IS NULL OR
               v.assignment_source IN ('general_queue','area_unassigned')))
             OR v.assignment_source='area_fallback'
             OR (v.assignment_source='area' AND v.assignment_area IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM public.crm_agent_area_rules r
                   WHERE r.company_id=v.company_id AND r.enabled=true
                     AND lower(r.area_name)=lower(v.assignment_area))))
      ORDER BY v.updated_at DESC LIMIT 200`, [companyId]);
  const items = queued.rows.map(row => ({
    conversationId: row.id,
    text: row.latest_body || '',
    botText: row.latest_bot_body || '',
    signal: row.assignment_area && Number(row.assignment_confidence) >= AREA_MIN_CONFIDENCE
      ? {area: row.assignment_area, confidence: Number(row.assignment_confidence)}
      : null
  }));
  return routeConversationsByArea(companyId, items, queryFn);
}

export async function saveAgentAreaConfig(companyId, config, queryFn) {
  await queryFn(
    `INSERT INTO public.crm_agent_area_settings(company_id,enabled,min_confidence)
     VALUES($1,$2,$3)
     ON CONFLICT(company_id) DO UPDATE
       SET enabled=EXCLUDED.enabled,min_confidence=EXCLUDED.min_confidence,
           updated_at=now()`,
    [companyId, config.enabled, AREA_MIN_CONFIDENCE]);
  const keys = config.rules.map(r => areaKey(r.area));
  await queryFn(
    `DELETE FROM public.crm_agent_area_rules
      WHERE company_id=$1 AND NOT (area_key=ANY($2::text[]))`,
    [companyId, keys.length ? keys : ['']]);
  for (const rule of config.rules) {
    await queryFn(
      `INSERT INTO public.crm_agent_area_rules
         (company_id,area_key,area_name,keywords,enabled,priority)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(company_id,area_key) DO UPDATE
         SET area_name=EXCLUDED.area_name,keywords=EXCLUDED.keywords,
             enabled=EXCLUDED.enabled,priority=EXCLUDED.priority,
             updated_at=now()`,
      [companyId, areaKey(rule.area), rule.area, rule.keywords,
       rule.enabled, rule.priority]);
  }
  for (const agent of config.agents) {
    // Company + role filter: an admin can never stamp an area on another
    // company's user, nor on an owner/manager through this endpoint.
    await queryFn(
      `UPDATE users SET agent_area=$3,agent_secondary_areas=$4
        WHERE id=$1 AND company_id=$2 AND role='agent' AND is_active=true`,
      [agent.id, companyId, agent.area, agent.secondary_areas]);
  }
  const saved = await readAgentAreaConfig(companyId, queryFn);
  let routing = null, routingError = null;
  if (config.enabled) {
    try { routing = await rerouteQueuedAreaConversations(companyId, queryFn); }
    catch (error) { routingError = error?.code || error?.message || 'routing_failed'; }
  }
  return {...saved, routing, ...(routingError ? {routing_error: routingError} : {})};
}

// Directory the CRM informs to KNJ (conversation_settings.routing_agents
// = [{area,agent_name,agent_id}]): ONLY active areas created by the user
// in this company, each with its real responsible (primary agent first,
// then secondary; least loaded/name breaks ties via chooseAreaAgent).
// Deactivating or deleting an area removes it from this list, so the
// next sync takes it out of the bot. An active area with no agent
// loaded cannot be informed (KNJ requires a real agent_name and a name
// is never invented); it still assigns in the CRM via the fallback
// responsible, it just is not named by the bot.
export function buildRoutingAgents(rules = [], agents = []) {
  const out = [];
  for (const area of activeAreaNames(rules)) {
    const agent = chooseAreaAgent(agents, area);
    const agentName = String(agent?.name || '').trim().replace(/\s+/g, ' ');
    if (!agent || !agentName || !/\p{L}/u.test(agentName)) continue;
    out.push({area, agent_name: agentName.slice(0, 80),
      ...(agent.id !== null && agent.id !== undefined && String(agent.id)
        ? {agent_id: String(agent.id).slice(0, 64)} : {})});
    if (out.length >= 50) break;
  }
  return out;
}

// Active areas + agents of ONE company -> routing directory for its
// KNJ bot: routing_areas = every active area name the user created in
// Configurar áreas for THIS company (e.g. the areas created in Zarko
// CRM under the Barão company go to Barão's bot, never the areas of
// the Zarko CRM company), routing_agents = the subset with a real
// responsible loaded. Missing area SQL means no user-created areas:
// empty directory (the bot must not keep stale/invented areas), never
// an error for sync. Every query is filtered by company_id.
export async function readRoutingDirectory(companyId, queryFn) {
  try {
    const [rules, agents] = await Promise.all([
      queryFn(`SELECT area_name AS area,keywords,enabled,priority
                 FROM public.crm_agent_area_rules
                WHERE company_id=$1
                ORDER BY priority DESC,area_name`, [companyId]),
      queryFn(`SELECT id,name,role,is_active,agent_area,agent_secondary_areas
                 FROM users
                WHERE company_id=$1 AND role='agent' AND is_active=true
                ORDER BY name`, [companyId])
    ]);
    const merged = mergeAreaRules(rules.rows, agents.rows);
    return {routing_areas: activeAreaNames(merged),
      routing_agents: buildRoutingAgents(merged, agents.rows)};
  } catch (error) {
    if (missingSchema(error)) return {routing_areas: [], routing_agents: []};
    throw error;
  }
}

export async function readRoutingAgents(companyId, queryFn) {
  return (await readRoutingDirectory(companyId, queryFn)).routing_agents;
}

export async function readActiveAreaNames(companyId, queryFn) {
  return (await readRoutingDirectory(companyId, queryFn)).routing_areas;
}

// Configuration endpoints. Registered from server/index.js with its
// auth/manager middleware so session rules stay in one place.
// Read: any member of the company — an agent sees the areas and his own
// assignment (read-only, agents list filtered to himself) instead of
// «Forbidden». Write stays owner/manager. Everything is scoped to
// req.user.company_id, so a Barão agent never sees Zarko areas.
export function registerAgentAreaRoutes(app, {auth, manager, query, asyncRoute, syncRoutingAgents}) {
  const syncToKnj = syncRoutingAgents || (async companyId => {
    const mod = await import('./knj-routing-sync.js');
    return mod.syncRoutingAgentsToKnj(companyId, query);
  });
  app.get('/api/agent-areas', auth, asyncRoute(async (req, res) => {
    const config = await readAgentAreaConfig(req.user.company_id, query);
    if (req.user.role === 'agent') {
      return res.json({...config, read_only: true,
        agents: (config.agents || []).filter(a => String(a.id) === String(req.user.id))});
    }
    res.json({...config, read_only: false});
  }));
  app.put('/api/agent-areas', auth, manager, asyncRoute(async (req, res) => {
    const config = validateAgentAreaConfig(req.body);
    if (config.error) return res.status(400).json({error: config.error});
    try {
      const saved = await saveAgentAreaConfig(req.user.company_id, config, query);
      // Saving Configurar áreas syncs ONLY the active user-created
      // areas to the company's KNJ bot (routing_agents): deactivating
      // or deleting an area takes it out of the bot. A sync failure
      // never undoes the saved areas; it is reported visibly.
      let knjRoutingSync = null;
      try { knjRoutingSync = await syncToKnj(req.user.company_id); }
      catch (e) {
        knjRoutingSync = {status: 'error',
          error: e?.code || e?.message || 'knj_routing_sync_failed'};
      }
      res.json({...saved, knj_routing_sync: knjRoutingSync});
    } catch (error) {
      if (missingSchema(error)) {
        return res.status(409).json({error:
          'Falta correr scripts/agent-area-routing.sql en la base del CRM Zarko',
          code: 'AGENT_AREA_SQL_PENDING'});
      }
      throw error;
    }
  }));
}
