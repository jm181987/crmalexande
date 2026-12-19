// Who sent each chat message, for the Conversations thread.
// KNJ messages carry knjpro_origin (contact|bot|human|unknown) and/or a
// knjpro: external_id. Other providers keep their previous rendering:
// identity is only labelled for KNJ rows and CRM human senders.
const BOT_ORIGINS = ['bot', 'ai', 'ia', 'assistant', 'followup', 'follow_up', 'follow-up'];
const HUMAN_ORIGINS = ['human', 'agent', 'crm', 'operator', 'manual', 'campaign',
  'broadcast', 'reminder', 'appointment'];

export function companyAiName(companyName, lang = 'es') {
  const name = String(companyName || '').trim().replace(/\s+/g, ' ');
  if (name) return name + ' IA';
  return {es: 'Asistente IA', pt: 'Assistente IA', en: 'AI Assistant'}[lang] || 'Asistente IA';
}

export function messageIdentity(message, contactName, lang = 'es', companyName = null) {
  // The conversation tenant's registered name wins; the caller's active
  // company is only a fallback. Never hardcode a provider brand here.
  const registeredCompany = String(message?.company_name || companyName || '')
    .trim().replace(/\s+/g, ' ');
  const aiName = companyAiName(registeredCompany, lang);
  const external = String(message?.external_id || '');
  const isKnj = external.startsWith('knjpro:') || Boolean(message?.knjpro_origin);
  const origin = String(message?.knjpro_origin || '').toLowerCase();
  const labels = {
    customer: {es: 'Cliente', pt: 'Cliente', en: 'Customer'},
    human: {es: 'Humano', pt: 'Humano', en: 'Human'},
    unknown: {es: 'WhatsApp', pt: 'WhatsApp', en: 'WhatsApp'}
  };
  const pick = key => labels[key][lang] || labels[key].es;

  if (message?.direction === 'internal') return {kind: 'internal', side: 'center', label: null};
  // Origin wins over a stale direction: rows synced before the in/out fix
  // were stored inbound even when the bot/human sent them.
  if (BOT_ORIGINS.includes(origin)) {
    return {kind: 'bot', side: 'right', label: '🤖 ' + aiName, name: aiName};
  }
  if (HUMAN_ORIGINS.includes(origin) || (isKnj && message?.sender_id)) {
    const name = message?.sender_name || pick('human');
    // Human takeover replies are identified as agent + area in the CRM:
    // the conversation's attention/assignment area wins (the sector the
    // client was derived to), else the sender's registered area.
    const area = String(message?.conversation_area || message?.sender_area || '')
      .trim().replace(/\s+/g, ' ');
    return {kind: 'human', side: 'right',
      label: '👤 ' + name + (area ? ' · ' + area : ''), name,
      ...(area ? {area} : {})};
  }
  if (origin === 'contact' || (isKnj && message?.direction !== 'outbound')) {
    const name = contactName || pick('customer');
    return {kind: 'customer', side: 'left', label: '👤 ' + name, name};
  }
  if (isKnj && origin === 'unknown') {
    const name = registeredCompany || pick('unknown');
    return {kind: 'unknown', side: 'right', label: name, name};
  }
  if (isKnj && message?.direction === 'outbound' && !message?.sender_id) {
    return {kind: 'bot', side: 'right', label: '🤖 ' + aiName, name: aiName};
  }
  const out = message?.direction === 'outbound';
  const humanArea = out && message?.sender_name
    ? String(message?.conversation_area || message?.sender_area || '')
        .trim().replace(/\s+/g, ' ') : '';
  return {kind: out ? 'human' : 'customer', side: out ? 'right' : 'left',
    label: out && message?.sender_name
      ? message.sender_name + (humanArea ? ' · ' + humanArea : '') : null,
    name: out ? (message?.sender_name || null) : (contactName || null),
    ...(humanArea ? {area: humanArea} : {})};
}
