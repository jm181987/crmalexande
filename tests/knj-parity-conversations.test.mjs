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
  for (const type of ['sticker', 'ptt']) {
    assert.equal(validateMessage({to: TO, type, media_url: 'https://example.com/a.webp',
      quoted_message_id: 'ABC123'}).type, type);
  }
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
  assert.ok(reaction.body.includes(':ABC]'));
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
