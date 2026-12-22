import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateMessage, normalizeKnjproWebhook} from '../server/knjpro.js';
import {MEDIA_BY_MIME, KNJ_MEDIA_MAX_BYTES, mediaSignatureOk,
  resolveKnjTargetMessage, quotedMarkerLine} from '../server/knjpro-messaging.js';
import {actionForRequest} from '../server/user-permissions.js';

const src = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const TO = '59894920949';

test('validateMessage accepts the KNJ parity contract shapes', () => {
  assert.deepEqual(
    validateMessage({to: TO, type: 'text', text: 'Sí', quoted_message_id: 'ABC123', pause_ai: true}),
    {to: TO, type: 'text', text: 'Sí', quoted_message_id: 'ABC123', pause_ai: true});
  assert.deepEqual(
    validateMessage({to: TO, type: 'reaction', reaction: '❤️', target_message_id: 'ABC123'}),
    {to: TO, type: 'reaction', reaction: '❤️', target_message_id: 'ABC123'});
  assert.equal(validateMessage({to: TO, type: 'reaction', reaction: '', target_message_id: 'ABC123'}).reaction, '');
  assert.deepEqual(
    validateMessage({to: TO, type: 'location', location: {latitude: -30.9, longitude: -55.5, name: 'Local'}}).location,
    {latitude: -30.9, longitude: -55.5, name: 'Local'});
  assert.deepEqual(
    validateMessage({to: TO, type: 'contact', contact: {name: 'Ana', phone: '+598 99 123 456'}}).contact,
    {name: 'Ana', phone: '59899123456'});
  assert.equal(validateMessage({to: TO, type: 'sticker', media_url: 'https://example.com/a.webp',
    quoted_message_id: 'ABC123'}).type, 'sticker');
  // Real KNJ contract: voice note is type:'audio' + ptt:true.
  assert.deepEqual(validateMessage({to: TO, type: 'ptt', media_url: 'https://example.com/a.ogg',
    filename: 'a.ogg', caption: 'x'}),
    {to: TO, type: 'audio', ptt: true, media_url: 'https://example.com/a.ogg'});
  assert.equal(validateMessage({to: TO, type: 'audio', ptt: true,
    media_url: 'https://example.com/a.ogg'}).ptt, true);
});

test('validateMessage rejects invalid parity payloads', () => {
  assert.throws(() => validateMessage({to: TO, type: 'reaction', reaction: '❤️'}));
  assert.throws(() => validateMessage({to: TO, type: 'location', location: {latitude: 999, longitude: 0}}));
  assert.throws(() => validateMessage({to: TO, type: 'contact', contact: {name: 'Ana', phone: '12'}}));
  assert.throws(() => validateMessage({to: TO, type: 'text', text: 'x', quoted_message_id: 'a b]'}));
  assert.throws(() => validateMessage({to: TO, type: 'sticker', media_url: 'http://example.com/a.webp'}));
});

const webhook = message => normalizeKnjproWebhook({
  event: 'message.received', instance_id: '3',
  message: {id: 'M1', phone: TO, direction: 'in', ...message}});

test('inbound sticker/ptt keep their kind in the media marker', () => {
  assert.match(webhook({type: 'sticker', media_url: 'https://cdn.example.com/s.webp'}).body,
    /\[CRM_MEDIA:sticker:https:\/\/cdn\.example\.com\/s\.webp:/);
  assert.match(webhook({type: 'ptt', media_url: 'https://cdn.example.com/v.ogg'}).body,
    /\[CRM_MEDIA:ptt:https:\/\/cdn\.example\.com\/v\.ogg:/);
  assert.match(webhook({type: 'voice', media_url: 'https://cdn.example.com/v.ogg'}).body,
    /\[CRM_MEDIA:ptt:/);
});

test('inbound reaction/location/contact/quote normalize to markers', () => {
  const reaction = webhook({type: 'reaction', reaction: {text: '👍', target_message_id: 'ABC'}});
  assert.match(reaction.body, /^\[CRM_REACTION:/);
  assert.ok(reaction.body.includes(encodeURIComponent('👍')));
  assert.ok(reaction.body.includes(':ABC:contact]'));
  const location = webhook({type: 'location',
    location: {latitude: -30.9, longitude: -55.5, name: 'Plaza [x]'}});
  assert.match(location.body, /^\[CRM_LOCATION:-30\.9:-55\.5:/);
  assert.ok(!location.body.includes('[x]'), 'marker values are encoded');
  const contact = webhook({type: 'contact',
    contact_card: {name: 'Ana: María', phone: '+59899123456'}});
  assert.match(contact.body, /^\[CRM_CONTACT:/);
  assert.ok(contact.body.includes(':59899123456]'));
  const vcard = webhook({type: 'contacts',
    vcard: 'BEGIN:VCARD\nFN:Beto\nTEL;type=CELL:+5555999998888\nEND:VCARD'});
  assert.ok(vcard.body.includes(':5555999998888]'));
  const quoted = webhook({type: 'text', body: 'Dale',
    quoted_message: {id: 'Q1', body: '¿Precio?', sender_name: 'Cliente'}});
  assert.match(quoted.body, /^\[CRM_QUOTED:Q1:/);
  assert.ok(quoted.body.endsWith('\nDale'));
});

test('sender identity contact is never mistaken for a contact card', () => {
  const event = webhook({type: 'text', body: 'Hola', contact: {phone: TO, name: 'Cliente'}});
  assert.equal(event.body, 'Hola');
});

test('media kinds, signatures and caps', () => {
  assert.equal(MEDIA_BY_MIME['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], 'document');
  assert.equal(MEDIA_BY_MIME['video/webm'], 'video');
  assert.equal(MEDIA_BY_MIME['image/gif'], 'image');
  assert.ok(KNJ_MEDIA_MAX_BYTES.sticker < KNJ_MEDIA_MAX_BYTES.image);
  assert.ok(mediaSignatureOk('image/gif', Buffer.from('GIF89a....')));
  assert.ok(mediaSignatureOk('application/zip', Buffer.from([80, 75, 3, 4])));
  assert.ok(mediaSignatureOk('text/plain', Buffer.from('hola')));
  assert.ok(!mediaSignatureOk('text/plain', Buffer.from([104, 0, 105])));
  assert.ok(!mediaSignatureOk('image/webp', Buffer.from('not a webp file!')));
});

test('quote/reaction target resolves only inside company+conversation', async () => {
  const req = {user: {company_id: 'company-1'}};
  const id = '11111111-1111-4111-8111-111111111111';
  const ok = await resolveKnjTargetMessage(req, 'conv-1', id, async (sql, args) => {
    assert.match(sql, /c\.company_id=\$3/);
    assert.deepEqual(args, [id, 'conv-1', 'company-1']);
    return {rows: [{id, body: '¿Precio?\n[CRM_MEDIA:image:https://x/y.jpg:y.jpg]',
      direction: 'inbound', external_id: 'knjpro:3:ABC123', sender_name: null}]};
  });
  assert.equal(ok.quoted.knj_id, 'ABC123');
  assert.equal(ok.quoted.preview, '¿Precio? [image]');
  assert.match(quotedMarkerLine(ok.quoted), /^\[CRM_QUOTED:ABC123::/);
  const noExternal = await resolveKnjTargetMessage(req, 'conv-1', id,
    async () => ({rows: [{id, body: 'x', direction: 'outbound', external_id: null}]}));
  assert.match(noExternal.error, /no tiene ID de WhatsApp/);
  const missing = await resolveKnjTargetMessage(req, 'conv-1', id, async () => ({rows: []}));
  assert.match(missing.error, /no está en esta conversación/);
  assert.deepEqual(await resolveKnjTargetMessage(req, 'conv-1', null), {quoted: null});
});

test('knjpro-action is an edit action for permissions', () => {
  assert.equal(actionForRequest('POST', '/api/conversations/abc/knjpro-action'), 'edit');
  assert.equal(actionForRequest('POST', '/api/conversations/abc/knjpro-send'), 'edit');
});

test('server routes gate parity to knjpro and degrade clearly', () => {
  const server = src('server/knjpro-messaging.js');
  assert.match(server, /\/knjpro-action/);
  assert.match(server, /requireKnjproProvider\(req, res\)/);
  assert.match(server, /knjpro_feature_unsupported/);
  assert.match(server, /todavía no soporta/);
  assert.match(server, /kind === 'sticker'/);
  assert.match(server, /kind === 'ptt'/);
  assert.match(server, /quoted_message_id: quoted\.knj_id/);
  // Reaction must not pause AI / take over.
  assert.match(server, /if \(kind !== 'reaction'\)/);
  // Agent visibility comes from conversationForUser (assignee scope).
  assert.match(server, /req\.user\.role === 'agent' \? ' AND c\.assignee_id=\$3'/);
});

test('UI exposes camera/mic/sticker/location/contact/quote/reaction, KNJ-only', () => {
  const ui = src('src/main.jsx');
  for (const needle of ['CameraCapture', 'getUserMedia', 'capture="environment"',
    'MediaRecorder', "{kind:'ptt'}", "{kind:'sticker'}", 'knjpro-action',
    'quoted_message_id:quoted.id', 'wa-quote-banner', 'wa-emoji-picker',
    'wa-reaction-chip', 'navigator.geolocation', 'isKnj&&mode===\'outbound\'',
    'parseChatMarkers', 'wa-download', 'compressImage']) {
    assert.ok(ui.includes(needle), 'missing UI piece: ' + needle);
  }
  // No new polling was added for parity features.
  assert.ok(!ui.includes('knjpro-action\',\'GET\''));
});

test('message actions validate and webhook subscribes message + appointment events', async () => {
  const {validateMessageAction, validateWebhookConfig, KNJ_WEBHOOK_EVENTS} =
    await import('../server/knjpro.js');
  assert.deepEqual(validateMessageAction({action: 'edit', text: ' corregido '}),
    {action: 'edit', text: 'corregido'});
  assert.deepEqual(validateMessageAction({action: 'forward', to: '+59899123456', pause_ai: true}),
    {action: 'forward', to: '59899123456', pause_ai: true});
  assert.deepEqual(validateMessageAction({action: 'typing'}), {action: 'typing', state: 'composing'});
  assert.throws(() => validateMessageAction({action: 'pin'}));
  assert.throws(() => validateMessageAction({action: 'edit', text: ' '}));
  assert.equal(KNJ_WEBHOOK_EVENTS.length, 9); // 6 message + 3 appointment (agenda sync)
  const wh = validateWebhookConfig({url: 'https://crm.example.com/api/webhooks/knjpro',
    secret: 's'.repeat(32)});
  assert.deepEqual(wh.events, KNJ_WEBHOOK_EVENTS);
  const admin = src('server/knjpro-admin.js');
  assert.match(admin, /WEBHOOK_EVENTS = KNJ_WEBHOOK_EVENTS/);
  assert.match(admin, /message\.reaction.*message\.edited.*message\.deleted/s);
  assert.ok(src('src/knjpro-panel.jsx').includes("'message.reaction', 'message.edited', 'message.deleted'"));
});

test('inbound reaction/edited/deleted events normalize and store as mutations', async () => {
  const reaction = normalizeKnjproWebhook({event: 'message.reaction', instance_id: '3',
    message: {id: 'ABC', phone: TO, direction: 'in', type: 'reaction',
      reaction: {emoji: '❤️', target_message_id: 'ABC', from_me: false}}});
  assert.equal(reaction.event, 'message.reaction');
  assert.match(reaction.body, /:ABC:contact\]$/);
  const edited = normalizeKnjproWebhook({event: 'message.edited', instance_id: '3',
    message: {id: 'ABC', phone: TO, direction: 'in', type: 'text', body: 'nuevo', edited: true}});
  assert.equal(edited.body, 'nuevo\n[CRM_EDITED]');
  const deleted = normalizeKnjproWebhook({event: 'message.deleted', instance_id: '3',
    message: {id: 'ABC', phone: TO, direction: 'in', deleted: true}});
  assert.equal(deleted.body, '[Mensaje eliminado]');
  // ptt flag + quoted flat fields from KNJ history/webhook
  const voice = webhook({type: 'audio', ptt: true, media_url: 'https://cdn.example.com/v.ogg',
    quoted_message_id: 'Q9', quoted_preview: '¿Precio?'});
  assert.match(voice.body, /\[CRM_QUOTED:Q9:/);
  assert.match(voice.body, /\[CRM_MEDIA:ptt:/);

  const {storeKnjproEvent} = await import('../server/knjpro-messaging.js');
  const calls = [];
  const queryFn = async (sql, args) => {
    calls.push([sql, args]);
    if (/FROM contacts/.test(sql)) return {rowCount: 1, rows: [{id: 'c1', name: 'Ana', phone: TO, push_name: null}]};
    if (/FROM conversations/.test(sql) && /contact_id/.test(sql)) return {rowCount: 1, rows: [{id: 'conv1', assignee_id: null}]};
    if (/SELECT m\.id,m\.body FROM messages/.test(sql)) return {rowCount: 1, rows: [{id: 'm1', body: 'viejo'}]};
    return {rowCount: 1, rows: [{id: 'x'}]};
  };
  const r1 = await storeKnjproEvent('company-1', reaction, {queryFn});
  assert.equal(r1.stored, true);
  assert.ok(calls.some(([sql, args]) => /INSERT INTO messages/.test(sql) &&
    String(args[3]).includes(':reaction:')), 'reaction stored as separate marker row');
  calls.length = 0;
  const r2 = await storeKnjproEvent('company-1', edited, {queryFn});
  assert.equal(r2.updated, true);
  assert.ok(calls.some(([sql, args]) => /UPDATE messages SET body/.test(sql) &&
    String(args[1]).includes('[CRM_EDITED]')));
});

test('message-action route gates windows, destination scope and errors', () => {
  const server = src('server/knjpro-messaging.js');
  assert.match(server, /knjpro-message-action/);
  assert.match(server, /15 \* 60 \* 1000/);
  assert.match(server, /48 \* 3600 \* 1000/);
  assert.match(server, /edit_expired/);
  assert.match(server, /KNJ_ACTION_ERRORS\[e\.knjCode\]/);
  assert.equal(actionForRequest('POST', '/api/conversations/abc/knjpro-message-action'), 'edit');
  const ui = src('src/main.jsx');
  for (const needle of ['knjLabels.edit', 'deleteMessage', 'forwardMessage', 'wa-deleted']) {
    assert.ok(ui.includes(needle), 'missing UI piece: ' + needle);
  }
});
