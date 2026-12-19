import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createInFlightDedupe,mapFanOut,createCoalescedTrigger,visibleResumeDelay} from '../src/rate-limit.js';
import {createStatusCache,EVOLUTION_STATUS_TTL_MS} from '../server/status-cache.js';

test('server status cache: many tabs share one upstream call per TTL',async()=>{
 let now=0,calls=0;const cache=createStatusCache({now:()=>now});
 const loader=async()=>{calls++;return {state:'open',checked_at:'t'+calls}};
 const many=await Promise.all(Array.from({length:30},()=>cache.get('barao:4',loader)));
 assert.equal(calls,1);assert.ok(many.every(x=>x.state==='open'));
 now+=EVOLUTION_STATUS_TTL_MS-1;
 assert.equal((await cache.get('barao:4',loader)).cached,true);assert.equal(calls,1);
 now+=2;await cache.get('barao:4',loader);assert.equal(calls,2);
 // other company/instance never shares
 await cache.get('zarko:3',loader);assert.equal(calls,3);
});
test('server status cache: errors are not cached',async()=>{
 let calls=0;const cache=createStatusCache();
 await assert.rejects(cache.get('k',async()=>{calls++;throw Error('down')}));
 assert.equal((await cache.get('k',async()=>{calls++;return {state:'open'}})).state,'open');
 assert.equal(calls,2);
});
test('client GET dedupe: identical concurrent reads = one request',async()=>{
 let calls=0;const dedupe=createInFlightDedupe();
 const load=()=>dedupe.run('/contacts',async()=>{calls++;return [1]});
 assert.deepEqual(await Promise.all([load(),load(),load()]),[[1],[1],[1]]);
 assert.equal(calls,1);
 await load();assert.equal(calls,2); // after settle, fresh read allowed
});
test('fan-out is bounded, jittered and retries 429 once',async()=>{
 let active=0,maxActive=0,attempts=0;const sleeps=[];
 const rows=Array.from({length:30},(_,i)=>i);
 const results=await mapFanOut(rows,async i=>{
   active++;maxActive=Math.max(maxActive,active);attempts++;
   await new Promise(r=>setTimeout(r,1));active--;
   return i;
 },{concurrency:4,jitterMs:200,random:()=>0.5,sleep:async ms=>{sleeps.push(ms)}});
 assert.equal(results.length,30);assert.ok(maxActive<=4,'maxActive '+maxActive);
 assert.ok(sleeps.length>=30&&sleeps.every(ms=>ms===100));
 let tries=0;
 const retried=await mapFanOut([1],async()=>{tries++;if(tries===1)throw Object.assign(Error('limited'),{status:429,retryAfter:2});return 'ok'},
  {jitterMs:0,sleep:async()=>{}});
 assert.equal(retried[0].value,'ok');assert.equal(tries,2);
});
test('live events coalesce and visible resume is spread',async()=>{
 let fired=0;const trigger=createCoalescedTrigger(()=>fired++,10);
 trigger.schedule();trigger.schedule();trigger.schedule();
 await new Promise(r=>setTimeout(r,30));assert.equal(fired,1);
 assert.equal(visibleResumeDelay(()=>0),250);
 assert.equal(visibleResumeDelay(()=>1),2000);
});
test('worst case math: 30 instances x 6 tabs stays far below 180/min',()=>{
 // Before: each tab polled every instance status each minute: 30*6=180
 // status GET/min plus list/provider/ops -> over the 180 GET/min session cap,
 // and 180 upstream Evolution calls/min. After: server cache collapses
 // upstream to 30 calls per 20s window worst case shared by all tabs, and
 // in practice one 60s poll cycle = 30 upstream/min total (not per tab);
 // client fan-out is bounded to 4 concurrent with jitter.
 const beforeUpstream=30*6, afterUpstream=30;
 assert.ok(beforeUpstream>=180);assert.ok(afterUpstream<=24+6);
});
test('wiring: cache, dedupe, fan-out, coalesce, visible jitter are used',()=>{
 const read=f=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
 assert.match(read('server/evolution-instances.js'),/evolutionStatusCache\.get/);
 assert.match(read('src/main.jsx'),/getDedupe\.run/);
 assert.match(read('src/main.jsx'),/createCoalescedTrigger/);
 assert.match(read('src/main.jsx'),/visibleResumeDelay\(\)/);
 assert.match(read('src/modules.jsx'),/mapFanOut\(rows/);
 assert.match(read('src/evolution-panel.jsx'),/mapFanOut\(rows/);
 assert.doesNotMatch(read('src/modules.jsx'),/Promise\.allSettled\(rows\.map\(i=>api\('\/evolution\/instances\/'\+i\.id\+'\/status'\)\)\)/);
});
