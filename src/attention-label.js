// Attention identity shown in the chat list and thread header.
// Before takeover the AI attends and the detected area is named; once an
// agent takes the chat it is human attention, with the area kept visible.
import {companyAiName} from './message-identity.js';

const COPY = {
  es: {human: 'Atención humana', paused: 'IA pausada', detected: 'área detectada',
    active: 'IA activa', assignedTo: 'asignado a', queue: 'Cola general', queueArea: 'Cola'},
  pt: {human: 'Atendimento humano', paused: 'IA pausada', detected: 'área detectada',
    active: 'IA ativa', assignedTo: 'atribuído a', queue: 'Fila geral', queueArea: 'Fila'},
  en: {human: 'Human attention', paused: 'AI paused', detected: 'detected area',
    active: 'AI active', assignedTo: 'assigned to', queue: 'General queue', queueArea: 'Queue'}
};

export const isHumanAttention = conv => conv?.attention_mode === 'human';

export function attentionLabel(conv, lang = 'es') {
  const t = COPY[lang] || COPY.es;
  const area = conv?.attention_area || conv?.assignment_area || conv?.assignee_area || null;
  const pct = conv?.assignment_confidence != null && area
    ? ' · ' + Math.round(Number(conv.assignment_confidence) * 100) + '%' : '';
  if (isHumanAttention(conv)) {
    const who = conv?.assignee_name || conv?.attention_by_name || t.human;
    return '👤 ' + who + (area ? ' · ' + area : '') +
      ' · ' + t.human + ' · ' + t.paused;
  }
  const ai = '🤖 ' + companyAiName(conv?.company_name, lang);
  if (conv?.assignee_name) {
    return ai + (area ? ' · ' + area + ' ' + t.detected : '') + pct +
      ' · ' + t.assignedTo + ' ' + conv.assignee_name;
  }
  if (area) return ai + ' · ' + t.queueArea + ' ' + area + pct + ' · ' + t.active;
  return ai + ' · ' + t.queue + ' · ' + t.active;
}
