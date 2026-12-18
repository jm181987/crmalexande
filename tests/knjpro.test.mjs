import test from 'node:test';
import assert from 'node:assert/strict';
import {createKnjproClient} from '../server/knjpro.js';

const token='a'.repeat(64);
test('status uses documented endpoint and bearer auth',async()=>{
 const client=createKnjproClient({token,fetchImpl:async(url,options)=>{
  assert.equal(url,'https://bots.knjpro.site/api/v1/admin/instances/123');
  assert.equal(options.headers.Authorization,'Bearer '+token);
  assert.equal(options.redirect,'error');
  return new Response(JSON.stringify({data:{status:'connected'}}));
 }});
 assert.equal((await client.instance('123')).data.status,'connected');
});
test('invalid IDs and unconfirmed actions never call upstream',()=>{
 const client=createKnjproClient({token,fetchImpl:()=>assert.fail('Unexpected network request')});
 assert.throws(()=>client.instance('../companies'));
 assert.throws(()=>client.action('123','relink'));
});
test('upstream errors do not expose response body',async()=>{
 const client=createKnjproClient({token,fetchImpl:async()=>new Response('private details',{status:403})});
 await assert.rejects(client.permissions(),{message:'KNJ request failed: HTTP 403'});
});
test('QR PNG uses binary response',async()=>{
 const client=createKnjproClient({token,fetchImpl:async(url,options)=>{
  assert.match(url,/\/instances\/123\/qr\?format=png$/);
  assert.equal(options.headers.Accept,'image/png');
  return new Response(new Uint8Array([137,80,78,71]),{headers:{'content-type':'image/png'}});
 }});
 assert.deepEqual(new Uint8Array(await client.qr('123','png')),new Uint8Array([137,80,78,71]));
});
