// Pure helpers for the Conversaciones screen: one combined incremental poll
// instead of separate list/messages/agents/notification timers, and merges
// that never duplicate a message or lose the open thread.

// One tick every 6 s serves the open thread (incremental, after-cursor);
// the conversation list rides along every 5th tick (30 s) or whenever the
// server reports new messages, agents every 50th tick (~5 min).
export const CHAT_POLL_MS = 6000;
export const CHAT_LIST_EVERY_TICKS = 5;
export const CHAT_AGENTS_EVERY_TICKS = 50;
export const INCOMING_POLL_MS = 20000;

const byTimeThenId = (a, b) => {
  const ta = Date.parse(a?.created_at) || 0, tb = Date.parse(b?.created_at) || 0;
  if (ta !== tb) return ta - tb;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
};

// Merge an incremental batch into the open thread: dedupe by id (and by
// external_id for rows re-fetched after a full refresh), keep chronological
// order, cap the in-memory window to the newest rows.
export function mergeMessages(existing, incoming, cap = 500) {
  const seenIds = new Set(), seenExternal = new Set(), out = [];
  for (const m of [...(existing || []), ...(incoming || [])]) {
    if (!m || m.id === undefined || m.id === null) continue;
    const external = m.external_id ? String(m.external_id) : null;
    if (seenIds.has(m.id)) continue;
    if (external && seenExternal.has(external)) continue;
    seenIds.add(m.id);
    if (external) seenExternal.add(external);
    out.push(m);
  }
  out.sort(byTimeThenId);
  return out.length > cap ? out.slice(out.length - cap) : out;
}

export function lastMessageCursor(messages) {
  if (!messages?.length) return null;
  return [...messages].sort(byTimeThenId).at(-1)?.id ?? null;
}

// The list endpoint returns the newest 200 conversations; if the open thread
// falls out of that window (e.g. its updated_at is older than 200 others)
// keep the previous row so the chat pane does not vanish mid-conversation.
export function mergeConversationList(previous, next, selectedId) {
  const rows = Array.isArray(next) ? next : [];
  if (!selectedId || rows.some(x => x.id === selectedId)) return rows;
  const kept = (previous || []).find(x => x.id === selectedId);
  return kept ? [...rows, kept] : rows;
}
