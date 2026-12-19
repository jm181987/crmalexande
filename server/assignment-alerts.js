// Scope + shaping for assignment alerts served by the existing
// /dashboard/whatsapp-incoming poll (no extra requests).
// Agents only ever receive their own assignments (blocking modal);
// owner/manager receive every assignment in their company as an
// informative notice, modal only when they are the assignee.
export function assignmentAlertScope(user) {
  return ['owner', 'manager'].includes(user?.role) ? 'company' : 'mine';
}

export function shapeAssignmentAlert(row, userId) {
  const confidence = Number(row?.confidence);
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    assignee_id: row.assignee_id,
    assignee_name: row.assignee_name || null,
    area: row.area || null,
    source: row.source || null,
    reason: row.reason || null,
    confidence: Number.isFinite(confidence) && confidence > 0 ? confidence : null,
    contact_name: row.contact_name || null,
    contact_phone: row.contact_phone || null,
    last_message: row.last_message || null,
    unread_count: Number(row.unread_count) || 0,
    created_at: row.created_at,
    is_mine: row.assignee_id === userId,
    modal: row.assignee_id === userId,
  };
}
