// Agenda sync CRM Zarko <-> KNJ BOT CLOUD (pure logic, no DB, no network).
//
// Anti double-booking contract:
// - KNJ -> CRM: the bot webhook (appointment.created|updated|cancelled)
//   upserts into appointments with source='knj' + external_id=KNJ id.
//   Those rows are NEVER pushed back to KNJ (anti-loop).
// - CRM -> KNJ: appointments created/edited/deleted in the CRM UI are
//   pushed to KNJ (PUT /instances/{bot_id}/appointments/{crm_id}) only
//   when source != 'knj' and the company has a KNJ config. A failed push
//   never loses the CRM appointment; it is logged and reported as
//   sync:'failed' in the API response. No polling either way.
// - Bot appointments in status 'pending' block the CRM calendar exactly
//   like 'scheduled' ones (see the conflict check in server/index.js).
//
// Schema: scripts/agenda-sync-knj.sql must be run manually by Jorge in
// the CRM Zarko database before/with the deploy that enables this.

export const KNJ_APPOINTMENT_EVENTS = [
  'appointment.created', 'appointment.updated', 'appointment.cancelled'
];
export const isKnjAppointmentEvent = event => KNJ_APPOINTMENT_EVENTS.includes(event);

// KNJ status vocabulary (es) -> CRM appointments.status. English spellings
// are accepted too so a KNJ-side rename cannot silently drop bookings.
const KNJ_STATUS_MAP = {
  confirmada: 'scheduled', confirmado: 'scheduled', scheduled: 'scheduled',
  pendiente: 'pending', pending: 'pending',
  cancelada: 'cancelled', cancelado: 'cancelled', cancelled: 'cancelled',
  canceled: 'cancelled'
};
export const mapKnjAppointmentStatus = (status, event) => {
  if (event === 'appointment.cancelled') return 'cancelled';
  const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (!key) return 'pending'; // created/updated without status: not confirmed yet
  return KNJ_STATUS_MAP[key] || null;
};

const cleanText = (value, max) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).replace(/\s+/g, ' ').trim().slice(0, max);
  return text || null;
};
const isoOrNull = value => {
  if (value === null || value === undefined || value === '') return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};
const digitsPhone = value => {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw || /@lid(?:$|\b)/i.test(raw)) return null; // a LID is never a phone
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return /^\d{8,15}$/.test(digits) ? digits : null;
};

// Normalize one KNJ appointment webhook payload:
// {event, instance_id, company_id, appointment:{id, customer, phone,
//  service, person, start_at, end_at, status, channel}}
// Returns null for anything invalid so the handler can acknowledge
// without inventing a booking.
export function mapKnjAppointment(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const event = String(payload.event || payload.type || '');
  if (!isKnjAppointmentEvent(event)) return null;
  const a = payload.appointment && typeof payload.appointment === 'object' &&
    !Array.isArray(payload.appointment) ? payload.appointment : null;
  if (!a) return null;
  const externalId = a.id === null || a.id === undefined ? '' : String(a.id).trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(externalId)) return null;
  const startAt = isoOrNull(a.start_at ?? a.startAt ?? a.start);
  const endAt = isoOrNull(a.end_at ?? a.endAt ?? a.end);
  if (!startAt || !endAt || startAt >= endAt) return null;
  const status = mapKnjAppointmentStatus(a.status, event);
  if (!status) return null;
  const customer = cleanText(a.customer ?? a.customer_name ?? a.name, 200);
  const service = cleanText(a.service ?? a.title, 200);
  const title = [service, customer].filter(Boolean).join(' · ').slice(0, 300) || 'Cita KNJ';
  return {
    event,
    source: 'knj',
    external_id: externalId,
    title,
    customer,
    service,
    person: cleanText(a.person ?? a.owner ?? a.agent, 200),
    phone: digitsPhone(a.phone ?? a.customer_phone),
    channel: cleanText(a.channel, 40),
    start_at: startAt,
    end_at: endAt,
    status
  };
}

// CRM -> KNJ gate. Rows that came from KNJ (source='knj') never go back:
// that is the anti-loop rule. cfg is the company's KNJ config (or null);
// when provided it must be enabled with a bot/instance target.
export function shouldPush(appointment, cfg) {
  if (!appointment || typeof appointment !== 'object') return false;
  if (String(appointment.source || 'crm') === 'knj') return false;
  if (cfg === undefined) return true;
  if (!cfg || cfg.enabled === false) return false;
  return !!(cfg.bot_id || cfg.instance_id);
}

// CRM appointment row (+ joined contact_name/contact_phone/owner_name)
// -> KNJ PUT body. status is only scheduled|cancelled on this direction:
// a CRM-side delete/cancel pushes 'cancelled', everything else 'scheduled'.
export function buildKnjAppointmentPayload(appointment, {cancelled = false} = {}) {
  if (!appointment || typeof appointment !== 'object') {
    throw new TypeError('Invalid appointment');
  }
  const title = cleanText(appointment.title, 300);
  const startAt = isoOrNull(appointment.start_at);
  const endAt = isoOrNull(appointment.end_at);
  if (!title || !startAt || !endAt || startAt >= endAt) {
    throw new TypeError('Invalid appointment');
  }
  return {
    customer: cleanText(appointment.contact_name, 200) || title,
    phone: digitsPhone(appointment.contact_phone ?? appointment.phone),
    service: title,
    person: cleanText(appointment.owner_name ?? appointment.person, 200),
    start_at: startAt,
    end_at: endAt,
    status: cancelled || appointment.status === 'cancelled' ? 'cancelled' : 'scheduled'
  };
}

// Validate a CRM -> KNJ push body (client-side whitelist, same style as
// validateMessage/validateWebhookConfig in knjpro.js).
export function validateKnjAppointmentSync(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('Invalid appointment sync');
  }
  const payload = buildKnjAppointmentPayload({
    title: body.service ?? body.title,
    contact_name: body.customer,
    contact_phone: body.phone,
    owner_name: body.person,
    start_at: body.start_at,
    end_at: body.end_at,
    status: body.status
  }, {cancelled: body.status === 'cancelled'});
  if (body.status !== undefined && !['scheduled', 'cancelled'].includes(body.status)) {
    throw new TypeError('Invalid appointment status');
  }
  return payload;
}
