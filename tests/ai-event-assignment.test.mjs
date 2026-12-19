import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {classifyConversation, extractRoutingSignal, DEFAULT_AREA_RULES} from '../server/agent-areas.js';
import {normalizeKnjproWebhook} from '../server/knjpro.js';

test('AI routing signal: sector + percentage extracted from any provider shape', () => {
  assert.deepEqual(extractRoutingSignal({routing:{area:'Electrónicos',confidence:0.92}}),
    {area:'Electrónicos',confidence:0.92});
  assert.deepEqual(extractRoutingSignal({department:'Electrónicos',percentage:92}),
    {area:'Electrónicos',confidence:92});
  assert.deepEqual(extractRoutingSignal({area:'Ventas'}),
    {area:'Ventas',confidence:null});
  assert.equal(extractRoutingSignal({body:'hola'}), null);
});

test('signal without confidence defaults to 80%, not 0%: >=65% assigns', () => {
  const d = classifyConversation({text:'', rules:DEFAULT_AREA_RULES,
    signal:{area:'Electrónicos',confidence:null}});
  assert.equal(d.area,'Electrónicos');
  assert.equal(d.confidence,0.8);
  assert.ok(d.confidence >= 0.65);
  const low = classifyConversation({text:'', rules:DEFAULT_AREA_RULES,
    signal:{area:'Electrónicos',confidence:0.64}});
  assert.ok(low.confidence < 0.65);
});

test('KNJ bot reply carries routing signal for assignment event', () => {
  const ev = normalizeKnjproWebhook({event:'message.sent',instance_id:3,
    message:{id:'b1',to:'59894920949',body:'Te derivo al sector de Electrónicos',
      origin:'bot',routing:{area:'Electrónicos',confidence:0.92}}});
  assert.equal(ev.direction,'outbound');
  assert.deepEqual(ev.routing,{area:'Electrónicos',confidence:0.92});
});

test('every attending AI path routes the assignment event (inbound + bot outbound + duplicate)', () => {
  const bb = readFileSync(new URL('../server/builderbot.js',import.meta.url),'utf8');
  const ev = readFileSync(new URL('../server/evolution-instances.js',import.meta.url),'utf8');
  const knj = readFileSync(new URL('../server/knjpro-messaging.js',import.meta.url),'utf8');
  // BuilderBot/Sistema IA 2: signal extracted, outbound routes, duplicate retries.
  assert.match(bb,/extractRoutingSignal\(item,payload,data\)/);
  assert.match(bb,/botText:event\.direction==='outbound'\?event\.body:'',signal:event\.routing/);
  assert.match(bb,/existing\.rowCount\)\{const routing=await routeInboundByArea/);
  // Plataforma/Evolution: fromMe routes by context, duplicate retries.
  assert.match(ev,/text:direction==='inbound'\?String\(body\):''/);
  assert.match(ev,/dup\.rowCount\)\{[^}]*routeInboundByArea/);
  // KNJ: bot outbound routes, status-stored bot reply routes live.
  assert.match(knj,/aiOutbound/);
  assert.match(knj,/countUnread: false, touchNow: true/);
});
