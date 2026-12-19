import {visibleChatMessages, newestPageToChronological} from './chat-messages.js';
import {createTenantCache, tenantKey} from './tenant-cache.js';
import {knjproPhoneVariants} from './knjpro.js';

// Tenant-scoped conversation reads for the Conversaciones screen.
// Every query is filtered by the caller's company_id (and assignee for
// agents); caches are keyed company+user so payloads never cross tenants,
// while many simultaneous tabs/users of one tenant share one DB read per
// TTL window instead of stampeding on every poll tick / new message.
const listCache = createTenantCache({ttlMs: 2000});
const agentsCache = createTenantCache({ttlMs: 60000});
export const invalidateConversationList = companyId =>
  listCache.invalidatePrefix(String(companyId) + ':');

const isAgent = user => user.role === 'agent';

// Visibility rule: once a chat has a responsible, only that agent sees it.
// The company owner sees every chat (with responsible · area badge), and a
// global admin in support mode acts as owner on the active company
// (auth rewrites role to 'owner' + support_mode, verified against
// crm_platform_admins). Managers keep their existing full view; the
// general queue (no responsible) stays visible to owner/admin/manager,
// never to another agent.
export function canSeeConversation(user, conversation) {
  if (!user || !conversation) return false;
  if (String(conversation.company_id) !== String(user.company_id)) return false;
  if (isAgent(user)) {
    return Boolean(conversation.assignee_id) &&
      String(conversation.assignee_id) === String(user.id);
  }
  return ['owner', 'manager'].includes(user.role) || user.support_mode === true;
}

export async function conversationListRows(user, queryFn) {
  const key = tenantKey(user.company_id, isAgent(user) ? user.id : null, 'conv-list');
  return listCache.get(key, async () => {
    const args = isAgent(user) ? [user.company_id, user.id] : [user.company_id];
    const base =
      '(SELECT left(body,240) FROM messages m WHERE m.conversation_id=v.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,' +
      '(SELECT max(m.created_at) FROM messages m WHERE m.conversation_id=v.id) AS last_message_at ' +
      'FROM conversations v JOIN companies co ON co.id=v.company_id JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id ' +
      'LEFT JOIN users u ON u.id=v.assignee_id AND u.company_id=v.company_id WHERE v.company_id=$1' +
      (isAgent(user) ? ' AND v.assignee_id=$2' : '') +
      ' ORDER BY v.updated_at DESC,v.id DESC LIMIT 200';
    try {
      // v.* carries assignment_area/source/reason/confidence once
      // scripts/agent-area-routing.sql ran; assignee_area is the agent's
      // registered area so the badge always names agent + area.
      const r = await queryFn(
        'SELECT v.*,c.name AS contact_name,c.phone AS contact_phone,u.name AS assignee_name,' +
        'u.agent_area AS assignee_area,u.agent_secondary_areas AS assignee_secondary_areas,co.name AS company_name,' + base, args);
      return r.rows;
    } catch (error) {
      if (error?.code !== '42703') throw error;
      const r = await queryFn(
        'SELECT v.*,c.name AS contact_name,c.phone AS contact_phone,u.name AS assignee_name,co.name AS company_name,' + base, args);
      return r.rows;
    }
  });
}

export async function conversationAgentsRows(user, queryFn) {
  const key = tenantKey(user.company_id, null, 'conv-agents');
  return agentsCache.get(key, async () => {
    try {
      const r = await queryFn(
        "SELECT id,name,role,agent_area,agent_secondary_areas FROM users WHERE company_id=$1 AND is_active=true ORDER BY name",
        [user.company_id]);
      return r.rows;
    } catch (error) {
      if (error?.code !== '42703') throw error;
      const r = await queryFn(
        "SELECT id,name,role FROM users WHERE company_id=$1 AND is_active=true ORDER BY name",
        [user.company_id]);
      return r.rows;
    }
  });
}

// Chat thread rows for one conversation, including sibling WhatsApp threads
// of the same contact (duplicate conversation rows, or a LID-only contact
// later resolved to a phone) — strictly inside the caller's company, and
// for agents only threads assigned to them. Returns null when the
// conversation does not exist in this tenant (no cross-tenant visibility).
// Without afterId: newest 500. With afterId: incremental batch with a
// 2-minute overlap (client dedupes by id).
export async function chatMessageRows(user, conversationId, afterId, queryFn) {
  const identityArgs = [conversationId, user.company_id,
    ...(isAgent(user) ? [user.id] : [])];
  const identity = await queryFn(
    "SELECT v.contact_id,c.phone,c.custom_fields->>'whatsapp_lid' AS lid " +
    'FROM conversations v JOIN contacts c ON c.id=v.contact_id AND c.company_id=v.company_id ' +
    'WHERE v.id=$1 AND v.company_id=$2' + (isAgent(user) ? ' AND v.assignee_id=$3' : ''),
    identityArgs);
  if (!identity.rowCount) return null;
  const {contact_id, phone, lid} = identity.rows[0];
  const variants = knjproPhoneVariants(phone);
  // Resolve sibling conversation ids first (conversations+contacts of this
  // company only, phone-digits index), then read messages by
  // conversation_id index. The old single query OR-ed a regexp_replace over
  // every message row of the company on every 6 s poll tick.
  const siblings = await queryFn(
    "SELECT v.id FROM conversations v JOIN contacts sc ON sc.id=v.contact_id AND sc.company_id=v.company_id " +
    "WHERE v.company_id=$2 AND (v.id=$1 OR (v.channel='whatsapp' AND (" +
    "v.contact_id=$3 " +
    "OR ($4::text[] IS NOT NULL AND regexp_replace(coalesce(sc.phone,''),'[^0-9]','','g')=ANY($4::text[])) " +
    "OR ($5::text IS NOT NULL AND sc.custom_fields->>'whatsapp_lid'=$5)))) " +
    "AND ($6::uuid IS NULL OR v.id=$1 OR v.assignee_id=$6)",
    [conversationId, user.company_id, contact_id,
     variants.length ? variants : null, lid || null, isAgent(user) ? user.id : null]);
  const siblingIds = siblings.rows.map(row => row.id);
  if (!siblingIds.includes(conversationId)) siblingIds.push(conversationId);
  const args = [siblingIds, user.company_id, conversationId];
  let cursorSql = '', cursorRow = null;
  if (afterId) {
    const cursor = await queryFn(
      'SELECT m.created_at,m.id FROM messages m ' +
      'JOIN conversations v ON v.id=m.conversation_id AND v.company_id=$2 WHERE m.id=$1',
      [afterId, user.company_id]);
    if (cursor.rowCount) {
      cursorRow = cursor.rows[0];
      args.push(cursorRow.created_at);
      cursorSql = " AND m.created_at>($4::timestamptz - interval '2 minutes')";
    }
  }
  const order = cursorSql
    ? 'ORDER BY m.created_at ASC,m.id ASC LIMIT 200'
    : 'ORDER BY m.created_at DESC,m.id DESC LIMIT 500';
  // sender_area + conversation_area identify a human reply in the CRM as
  // agent + area (takeover), not just a bare name. Fallback keeps older
  // schemas (area SQL pending) reading exactly as before.
  const threadSql = extra =>
    `SELECT m.*,u.name AS sender_name,co.name AS company_name${extra} FROM messages m
     JOIN conversations v ON v.id=m.conversation_id AND v.company_id=$2
     JOIN companies co ON co.id=v.company_id
     LEFT JOIN users u ON u.id=m.sender_id AND u.company_id=v.company_id
     WHERE m.conversation_id=ANY($1::uuid[])
       AND (v.id=$3 OR m.direction IN ('inbound','outbound'))${cursorSql} ${order}`;
  let r;
  try {
    r = await queryFn(threadSql(
      ',u.agent_area AS sender_area,' +
      'COALESCE(v.attention_area,v.assignment_area) AS conversation_area'), args);
  } catch (error) {
    if (error?.code !== '42703') throw error;
    r = await queryFn(threadSql(''), args);
  }
  if (cursorSql) {
    const rows = visibleChatMessages(r.rows);
    const cursorTime = new Date(cursorRow.created_at).getTime();
    const hasNew = rows.some(m => m.id !== afterId &&
      (new Date(m.created_at).getTime() > cursorTime ||
        (new Date(m.created_at).getTime() === cursorTime &&
          String(m.id) > String(cursorRow.id))));
    return {rows, hasNew};
  }
  return {rows: newestPageToChronological(r.rows), hasNew: false};
}
