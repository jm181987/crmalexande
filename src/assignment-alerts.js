// Pure queue logic for the "new chat assigned to you" modal.
// The modal is global (mounted once in the app shell), so this queue lives
// above page navigation and never duplicates when switching modules.
export const ASSIGNMENT_SNOOZE_MS = 3 * 60 * 1000;
const MAX_QUEUE = 20;

const byCreated = (a, b) =>
  (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0);

// Only events assigned to me become a blocking modal. One entry per
// conversation: a newer assignment for the same chat replaces the old one
// (and clears any snooze, because responsibility just changed).
export function enqueueAssignmentAlerts(queue, events, userId, now = Date.now()) {
  const mine = (events || []).filter(e => e && e.assignee_id === userId && e.conversation_id);
  if (!mine.length) return queue;
  let next = [...queue];
  for (const event of [...mine].sort(byCreated)) {
    next = next.filter(x => x.conversation_id !== event.conversation_id);
    next.push({ ...event, key: event.conversation_id, snooze_until: 0, reminders: 0, queued_at: now });
  }
  return next.slice(-MAX_QUEUE);
}

// Events assigned to someone else: informative only (owner / global admin),
// never a blocking modal.
export function informativeAssignmentAlerts(events, userId) {
  return (events || []).filter(e => e && e.assignee_id && e.assignee_id !== userId);
}

// The one alert to show now: first in queue whose snooze has expired.
// Snoozed alerts reappear on their own after ASSIGNMENT_SNOOZE_MS.
export function currentAssignmentAlert(queue, now = Date.now()) {
  return (queue || []).find(x => !x.snooze_until || x.snooze_until <= now) || null;
}

export function snoozeAssignmentAlert(queue, conversationId, now = Date.now(), ms = ASSIGNMENT_SNOOZE_MS) {
  return (queue || []).map(x => x.conversation_id === conversationId
    ? { ...x, snooze_until: now + ms, reminders: (x.reminders || 0) + 1 }
    : x);
}

// "Atender ahora": drop the alert; the caller opens that exact chat.
export function attendAssignmentAlert(queue, conversationId) {
  return (queue || []).filter(x => x.conversation_id !== conversationId);
}

// A new customer message in a snoozed chat brings the modal back right away
// (updated with the latest message) instead of waiting out the snooze.
export function requeueAssignmentAlertForMessage(queue, message, userId) {
  if (!message || message.assignee_id !== userId || !message.conversation_id) return queue;
  let changed = false;
  const next = (queue || []).map(x => {
    if (x.conversation_id !== message.conversation_id || !x.snooze_until) return x;
    changed = true;
    return { ...x, snooze_until: 0, last_message: message.body || x.last_message,
      contact_name: message.contact_name || x.contact_name,
      contact_phone: message.contact_phone || x.contact_phone };
  });
  return changed ? next : queue;
}

export function assignmentConfidencePct(event) {
  const value = Number(event?.confidence);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round((value <= 1 ? value * 100 : value));
}
