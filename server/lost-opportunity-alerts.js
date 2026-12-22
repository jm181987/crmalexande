// Manager notice when an opportunity is confirmed as Perdido (lost) with
// the seller's reason. Stored in the existing audit_logs table (created by
// ensureUserPermissionSchema / scripts/user-action-permissions.sql, so no
// new SQL) and served on the existing /dashboard/whatsapp-incoming poll:
// no extra requests, no WhatsApp/email invented. Company-scoped; only
// owner/manager receive it (global admin in support mode acts as owner).
export function canSeeLostAlerts(user) {
  return ['owner', 'manager'].includes(user?.role);
}

const clean = (value, max = 300) => String(value ?? '').trim().slice(0, max) || null;

export function shapeLostAlert(row) {
  const details = row?.details && typeof row.details === 'object' ? row.details : {};
  return {
    id: 'lost:' + row.id,
    opportunity_id: row.entity_id || null,
    title: clean(details.title, 200),
    contact_name: clean(details.contact_name, 200),
    seller_name: clean(details.seller_name, 200),
    owner_name: clean(details.owner_name, 200),
    lost_reason: clean(details.lost_reason, 1000),
    created_at: row.created_at,
  };
}

export async function recordLostOpportunity(queryFn, {
  companyId, actor, opportunity, contactName, lostReason,
}) {
  const details = {
    title: clean(opportunity?.title, 200),
    contact_name: clean(contactName, 200),
    seller_name: clean(actor?.name, 200),
    owner_name: clean(opportunity?.owner_name, 200),
    lost_reason: clean(lostReason, 1000),
  };
  await queryFn(
    `INSERT INTO public.audit_logs(company_id,user_id,action,entity_type,entity_id,details)
     VALUES($1,$2,'opportunity_lost','opportunity',$3,$4)`,
    [companyId, actor?.id || null, opportunity?.id || null, JSON.stringify(details)]);
}

export async function fetchLostAlerts(queryFn, user, since) {
  if (!canSeeLostAlerts(user)) return [];
  const result = await queryFn(
    `SELECT a.id,a.entity_id,a.details,a.created_at
     FROM public.audit_logs a
     WHERE a.company_id=$1 AND a.action='opportunity_lost'
       AND a.created_at>$2::timestamptz
     ORDER BY a.created_at ASC LIMIT 20`,
    [user.company_id, since]);
  return result.rows.map(shapeLostAlert);
}
