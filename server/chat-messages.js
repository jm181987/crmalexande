// Pure shaping of the chat thread response.
//
// Root cause of "the incoming message is stored but never shows": the
// messages query used ORDER BY created_at ASC LIMIT 500, so once a thread
// passed 500 rows (easy after KNJ history syncs) every new inbound/bot
// message fell outside the page forever. Callers now fetch the NEWEST page
// (DESC + LIMIT, reversed here) or an incremental after-cursor batch.
//
// Dedupe: exact external_id duplicates collapse (webhook + sync echoes of
// the same KNJ message). The old content heuristic (same direction+body
// within 2 s) hid legitimate KNJ messages ("sí" twice, bot repeating a
// line), so it only applies to rows without a KNJ external_id, preserving
// the Evolution echo behaviour it was added for.
export function visibleChatMessages(rows) {
  const visible = [], seenExternal = new Set(), lastByBody = new Map();
  for (const m of rows || []) {
    if (m.direction !== 'inbound' && m.direction !== 'outbound') { visible.push(m); continue; }
    const external = String(m.external_id || '').trim();
    const externalKey = external ? m.direction + '|' + external : null;
    if (externalKey && seenExternal.has(externalKey)) continue;
    const isKnj = external.startsWith('knjpro:');
    if (!isKnj) {
      const contentKey = m.direction + '|' + String(m.body || '');
      const time = new Date(m.created_at).getTime(), prior = lastByBody.get(contentKey);
      if (Number.isFinite(time) && prior !== undefined && time - prior <= 2000 && time - prior >= 0) continue;
      if (Number.isFinite(time)) lastByBody.set(contentKey, time);
    }
    visible.push(m);
    if (externalKey) seenExternal.add(externalKey);
  }
  return visible;
}

// Rows arrive newest-first from SQL (DESC LIMIT n); the UI renders oldest
// first. Incremental after-cursor batches arrive oldest-first already.
export function newestPageToChronological(rows) {
  return visibleChatMessages([...(rows || [])].reverse());
}
