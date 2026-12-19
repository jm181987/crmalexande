// Who sent each chat message, for the Conversations thread.
// KNJ messages carry knjpro_origin (contact|bot|human|unknown) and/or a
// knjpro: external_id. Other providers keep their previous rendering:
// identity is only labelled for KNJ rows and CRM human senders.
const BOT_ORIGINS = ['bot', 'ai', 'ia', 'assistant', 'followup', 'follow_up', 'follow-up'];
const HUMAN_ORIGINS = ['human', 'agent', 'crm', 'operator', 'manual', 'campaign',
  'broadcast', 'reminder', 'appointment'];

export function messageIdentity(message, contactName, lang = 'es') {
  const external = String(message?.external_id || '');
  const isKnj = external.startsWith('knjpro:') || Boolean(message?.knjpro_origin);
  const origin = String(message?.knjpro_origin || '').toLowerCase();
  const labels = {
    customer: {es: 'Cliente', pt: 'Cliente', en: 'Customer'},
    human: {es: 'Humano', pt: 'Humano', en: 'Human'},
    unknown: {es: 'KNJ', pt: 'KNJ', en: 'KNJ'}
  };
  const pick = key => labels[key][lang] || labels[key].es;

  if (message?.direction === 'internal') return {kind: 'internal', side: 'center', label: null};
  // Origin wins over a stale direction: rows synced before the in/out fix
  // were stored inbound even when the bot/human sent them.
  if (BOT_ORIGINS.includes(origin)) {
    return {kind: 'bot', side: 'right', label: '🤖 IA KNJ', name: 'IA KNJ'};
  }
  if (HUMAN_ORIGINS.includes(origin) || (isKnj && message?.sender_id)) {
    const name = message?.sender_name || pick('human');
    return {kind: 'human', side: 'right', label: '👤 ' + name, name};
  }
  if (origin === 'contact' || (isKnj && message?.direction !== 'outbound')) {
    const name = contactName || pick('customer');
    return {kind: 'customer', side: 'left', label: '👤 ' + name, name};
  }
  if (isKnj && origin === 'unknown') {
    return {kind: 'unknown', side: 'right', label: pick('unknown'), name: 'KNJ'};
  }
  if (isKnj && message?.direction === 'outbound' && !message?.sender_id) {
    return {kind: 'bot', side: 'right', label: '🤖 IA KNJ', name: 'IA KNJ'};
  }
  const out = message?.direction === 'outbound';
  return {kind: out ? 'human' : 'customer', side: out ? 'right' : 'left',
    label: out && message?.sender_name ? message.sender_name : null,
    name: out ? (message?.sender_name || null) : (contactName || null)};
}
