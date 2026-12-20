import {signedMediaPath,mediaAuthorized,mediaRange} from './media-access.js';
import crypto from 'node:crypto';
import {query,tenantContext} from './db.js';
import {routeInboundByArea,maybeSendDerivationNotice,signHumanMessage} from './agent-areas.js';
import {createStatusCache} from './status-cache.js';
const evolutionStatusCache=createStatusCache();
const safe=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const cfg=()=>({url:(process.env.EVOLUTION_API_URL||'').replace(/\/$/,''),key:process.env.EVOLUTION_API_KEY,origin:(process.env.PUBLIC_APP_URL|| (process.env.VERCEL_PROJECT_PRODUCTION_URL?'https://'+process.env.VERCEL_PROJECT_PRODUCTION_URL:'')).replace(/\/$/,'')});
const ready=e=>(e.url.startsWith('https://')||(process.env.EVOLUTION_ALLOW_INSECURE_HTTP==='true'&&/^http:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?$/.test(e.url)))&&Boolean(e.key);
const webhookReady=e=>ready(e)&&e.origin.startsWith('https://');
const digest=s=>crypto.createHash('sha256').update(s).digest('hex');
const admin=(req,res,next)=>req.user.role==='agent'?res.sendStatus(403):next();
const instanceScope=req=>req.user.role==='agent'?' AND owner_user_id=$3':'';
const instanceArgs=(req,...args)=>req.user.role==='agent'?[...args,req.user.id]:args;
async function remote(e,path,method='GET',body,timeoutMs=12000){
 let response;
 try{response=await fetch(e.url+path,{method,headers:{apikey:e.key,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(timeoutMs)})}
 catch(err){console.error('Evolution network error',err?.cause?.code||err?.code||err?.name);throw Object.assign(new Error('Evolution API unreachable or timed out'),{status:502,phase:'network'})}
 const data=await response.json().catch(()=>({}));
 if(!response.ok){console.error('Evolution HTTP error',response.status,path.split('/').slice(0,3).join('/'));throw Object.assign(new Error('Evolution API returned HTTP '+response.status),{status:502,phase:'upstream',upstreamStatus:response.status})}
 return data;
}
async function recordConnection(instanceId,companyId,state,source){
 const value=String(state||'unknown').toLowerCase().slice(0,30);
 if(!/^[a-z0-9_-]{1,30}$/.test(value))return;
 const previous=await query('SELECT state FROM crm_evolution_connection_events WHERE instance_id=$1 ORDER BY id DESC LIMIT 1',[instanceId]);
 if(previous.rows[0]?.state===value)return;
 await query('INSERT INTO crm_evolution_connection_events(instance_id,company_id,state,source) VALUES($1,$2,$3,$4)',[instanceId,companyId,value,source]);
 await query("UPDATE crm_evolution_instances SET status=$2 WHERE id=$1 AND status <> 'deleted'",[instanceId,value]);
}
// Derivation identity on Plataforma/Evolution: one short follow-up on
// the same instance naming the responsible's real name + area. LID-only
// chats (no verified phone) and no-agent assignments send nothing.
async function derivationNoticeEvolution(inst,conversationId,phone,botText,routing){
 if(!/^\d{8,15}$/.test(String(phone||'')))return null;
 return maybeSendDerivationNotice({companyId:inst.company_id,conversationId,routing,botText,
  send:async text=>{const e=cfg();if(!ready(e))throw Object.assign(new Error('Evolution API no configurada'),{status:503});
   const sent=await remote(e,'/message/sendText/'+encodeURIComponent(inst.name),'POST',{number:phone,text});
   await query("INSERT INTO messages(conversation_id,direction,body,external_id) VALUES($1,'outbound',$2,$3) ON CONFLICT DO NOTHING",[conversationId,text,sent.key?.id?inst.name+':'+sent.key.id:null]);
   await query('UPDATE conversations SET updated_at=now() WHERE id=$1 AND company_id=$2',[conversationId,inst.company_id]);}},query);
}
// Send one bot-side text on the conversation's Evolution instance
// (derivation notice after AI reactivation/transfer). LID-only or
// unlinked chats throw; the caller records send_failed, never invents.
export async function sendEvolutionText(companyId,conversationId,phone,text){
 if(!/^\d{8,15}$/.test(String(phone||'')))throw Object.assign(new Error('Evolution: número no verificado'),{status:409});
 const c=await query('SELECT external_id FROM conversations WHERE id=$1 AND company_id=$2 AND channel=\'whatsapp\'',[conversationId,companyId]);
 const match=/^(crm-[a-z0-9-]{3,50}):/.exec(c.rows[0]?.external_id||'');
 if(!match)throw Object.assign(new Error('Evolution: conversación sin instancia vinculada'),{status:409});
 const inst=await query('SELECT id FROM crm_evolution_instances WHERE company_id=$1 AND name=$2',[companyId,match[1]]);
 if(!inst.rowCount)throw Object.assign(new Error('Evolution: instancia de otra empresa'),{status:403});
 const e=cfg();if(!ready(e))throw Object.assign(new Error('Evolution API no configurada'),{status:503});
 const sent=await remote(e,'/message/sendText/'+encodeURIComponent(match[1]),'POST',{number:phone,text});
 await query("INSERT INTO messages(conversation_id,direction,body,external_id) VALUES($1,'outbound',$2,$3) ON CONFLICT DO NOTHING",[conversationId,text,sent.key?.id?match[1]+':'+sent.key.id:null]);
 await query('UPDATE conversations SET updated_at=now() WHERE id=$1 AND company_id=$2',[conversationId,companyId]);
}
export async function removeEvolutionInstance(name){
 const e=cfg();
 if(!ready(e))throw Object.assign(new Error('Evolution API no configurada'),{status:503});
 try{await remote(e,'/instance/delete/'+encodeURIComponent(name),'DELETE');return {remote_removed:true}}
 catch(err){if(err.upstreamStatus===404)return {remote_removed:false,already_missing:true};throw err}
}
export async function createEvolutionInstanceForCompany(details,companyId,ownerUserId,database,response){
 const e=cfg(),label=details.label,name=details.name;if(!webhookReady(e))return response.status(503).json({error:'Evolution configuration incomplete',details:{evolution_url_set:Boolean(e.url),evolution_https:e.url.startsWith('https://'),insecure_http_opt_in:process.env.EVOLUTION_ALLOW_INSECURE_HTTP==='true',api_key_set:Boolean(e.key),public_app_url_set:Boolean(e.origin),public_app_https:e.origin.startsWith('https://')},hint:'PUBLIC_APP_URL can be set to the HTTPS CRM origin; VERCEL_PROJECT_PRODUCTION_URL is also supported.'});
 if(typeof label!=='string'||!label.trim()||label.length>100||typeof name!=='string'||!/^crm-[a-z0-9-]{3,50}$/.test(name))return response.status(400).json({error:'Use a unique instance name starting crm-'});
 const existing=await database.query('SELECT id FROM public.crm_evolution_instances WHERE name=$1',[name]);if(existing.rowCount)return response.status(409).json({error:'Instance name already exists'});
 const secret=crypto.randomBytes(32).toString('hex'),url=e.origin+'/api/webhooks/evolution/'+secret;
 let created;try{created=await remote(e,'/instance/create','POST',{instanceName:name,integration:'WHATSAPP-BAILEYS',qrcode:true})}catch(err){return response.status(502).json({error:err.message,phase:'instance_create',upstreamStatus:err.upstreamStatus||null})}
 try{await remote(e,'/webhook/set/'+encodeURIComponent(name),'POST',{webhook:{enabled:true,url,webhookByEvents:false,events:['MESSAGES_UPSERT','CONNECTION_UPDATE']}})}
 catch(err){return response.status(502).json({error:'Instance created remotely but webhook setup failed',phase:'webhook_setup',upstreamStatus:err.upstreamStatus||null,instance:name})}
 const row=await database.query('INSERT INTO public.crm_evolution_instances(company_id,name,label,webhook_secret_hash,status,owner_user_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,label,status,created_at',[companyId,name,label.trim(),digest(secret),'created',ownerUserId]);
 return response.status(201).json({...row.rows[0],qrcode:created.qrcode||null});
}

export function registerEvolutionInstances(app,auth){
 app.get('/api/evolution/config-check',auth,admin,(req,res)=>{const e=cfg();res.json({evolution_url_set:Boolean(e.url),evolution_https:e.url.startsWith('https://'),insecure_http_opt_in:process.env.EVOLUTION_ALLOW_INSECURE_HTTP==='true',api_key_set:Boolean(e.key),public_app_url_set:Boolean(e.origin),public_app_https:e.origin.startsWith('https://'),ready:Boolean(webhookReady(e)),api_ready:Boolean(ready(e)),hint:'Check Production environment and redeploy after changing variables. Values and secrets are never returned.'})});
 app.get('/api/evolution/instances',auth,safe(async(req,res)=>{const x=await query('SELECT id,name,label,status,created_at,owner_user_id FROM crm_evolution_instances WHERE company_id=$1 AND status <> \'deleted\' ORDER BY created_at DESC',[req.user.company_id]);res.json(x.rows)}));
 // Only a tenant owner may assign or unassign an instance to a user in the same company.
 app.put('/api/evolution/instances/:id/owner',auth,safe(async(req,res)=>{
  if(req.user.role!=='owner'&&req.actionPermissions?.['settings.bots']!==true)return res.sendStatus(403);
  const target=req.body?.user_id;
  if(target!==null&&(typeof target!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target)))return res.status(400).json({error:'Invalid user_id'});
  if(target!==null){
   const user=await query('SELECT id FROM users WHERE id=$1 AND company_id=$2 AND is_active=true',[target,req.user.company_id]);
   if(!user.rowCount)return res.sendStatus(404);
  }
  const changed=await query('UPDATE crm_evolution_instances SET owner_user_id=$3 WHERE id=$1 AND company_id=$2 RETURNING id,name,label,owner_user_id',[req.params.id,req.user.company_id,target]);
  if(changed.rowCount){await query("UPDATE conversations SET assignee_id=$3,updated_at=now() WHERE company_id=$1 AND channel='whatsapp' AND external_id LIKE $2 || ':%'",[req.user.company_id,changed.rows[0].name,target]);}
  if(!changed.rowCount)return res.sendStatus(404);
  res.json(changed.rows[0]);
 }));
 // Remove only obsolete CRM registrations. Never disconnect or delete a live Evolution instance.
 app.delete('/api/evolution/instances/:id',auth,admin,safe(async(req,res)=>{
  const found=await query('SELECT id,name FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!found.rowCount)return res.sendStatus(404);
  const e=cfg();if(!webhookReady(e))return res.status(503).json({error:'Evolution configuration incomplete'});
  try{
   await remote(e,'/instance/connectionState/'+encodeURIComponent(found.rows[0].name));
   return res.status(409).json({error:'La instancia todavía existe en Evolution. Solo se pueden quitar registros de instancias antiguas no encontradas (404).'});
  }catch(err){if(err.upstreamStatus!==404)throw err}
  await query('DELETE FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  res.json({removed:true,name:found.rows[0].name,history_preserved:true});
 }));
 app.post('/api/evolution/instances',auth,admin,safe(async(req,res)=>{
 return createEvolutionInstanceForCompany(req.body,req.user.company_id,req.user.id,{query},res);
 }));
 app.get('/api/evolution/instances/:id/status',auth,safe(async(req,res)=>{
 const x=await query('SELECT id,name FROM crm_evolution_instances WHERE id=$1 AND company_id=$2',[req.params.id,req.user.company_id]);if(!x.rowCount)return res.sendStatus(404);
 const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution configuration incomplete',code:'configuration'});
 // Cached 20s + in-flight deduped per company/instance: N tabs polling
 // status share one Evolution call and one DB write per window.
 const result=await evolutionStatusCache.get(req.user.company_id+':'+x.rows[0].id,async()=>{
  let d;
  try{d=await remote(e,'/instance/connectionState/'+encodeURIComponent(x.rows[0].name))}
  catch(err){if(err.upstreamStatus===404)return {state:'not_found',source:'evolution',hint:'Instance not found in the configured Evolution API; verify whether this is an old instance',checked_at:new Date().toISOString()};throw err}
  const state=String(d.instance?.state||d.instance?.connectionStatus||d.state||d.connectionStatus||d.status||'unknown').toLowerCase();
  // The upstream connection state is authoritative; stored webhook state may be stale.
  try{await recordConnection(x.rows[0].id,req.user.company_id,state,'poll')}catch(err){console.warn('Evolution status history unavailable',err.code||err.message)}
  return {state,source:'evolution',checked_at:new Date().toISOString()};
 });
 res.json(result);
 }));
 app.get('/api/evolution/instances/:id/history',auth,admin,safe(async(req,res)=>{
  const instance=await query('SELECT id FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!instance.rowCount)return res.sendStatus(404);
  const rows=await query('SELECT state,source,recorded_at FROM crm_evolution_connection_events WHERE instance_id=$1 AND company_id=$2 ORDER BY id DESC LIMIT 30',[req.params.id,req.user.company_id]);
  res.json(rows.rows);
 }));
 // Read-only diagnostics: never expose webhook URL or secret.
 app.get('/api/evolution/instances/:id/diagnostics',auth,admin,safe(async(req,res)=>{
  const row=await query('SELECT name,webhook_secret_hash FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!row.rowCount)return res.sendStatus(404);
  const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution configuration incomplete'});
  const name=row.rows[0].name;
  const connection=await remote(e,'/instance/connectionState/'+encodeURIComponent(name));
  let webhook=null,webhookError=null;
  try{
   const response=await remote(e,'/webhook/find/'+encodeURIComponent(name));
   const w=response.webhook||response;
   const url=String(w.url||'');
   const secret=url.match(/\/api\/webhooks\/evolution\/([a-f0-9]{64})(?:[/?#]|$)/i)?.[1];
   const events=Array.isArray(w.events)?w.events:[];
   webhook={enabled:w.enabled===true||w.enabled==='true',url_host_matches:url.startsWith(e.origin+'/api/webhooks/evolution/'),secret_matches:secret?digest(secret)===row.rows[0].webhook_secret_hash:false,messages_upsert_enabled:events.some(x=>String(x).toUpperCase().replace(/[.]/g,'_')==='MESSAGES_UPSERT')};
  }catch(err){webhookError=err.message}
  const counts=await query("SELECT (SELECT COUNT(*)::int FROM conversations WHERE company_id=$1 AND channel='whatsapp' AND external_id LIKE $2) AS conversations,(SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.company_id=$1 AND c.channel='whatsapp' AND c.external_id LIKE $2 AND m.direction='inbound') AS inbound_messages",[req.user.company_id,name+':%']);
  res.json({instance:name,state:connection.instance?.state||connection.state||'unknown',webhook,webhook_error:webhookError,stored:counts.rows[0]});
 }));
 app.get('/api/evolution/instances/:id/connect',auth,admin,safe(async(req,res)=>{
 const x=await query('SELECT name FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));if(!x.rowCount)return res.sendStatus(404);
 const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution API no está configurada'});const d=await remote(e,'/instance/connectionState/'+encodeURIComponent(x.rows[0].name));const state=String(d.instance?.state||d.state||'unknown').toLowerCase();if(['open','connected'].includes(state))return res.json({state,base64:null,code:null});const qr=await remote(e,'/instance/connect/'+encodeURIComponent(x.rows[0].name));res.json({state,base64:qr.base64||qr.qrcode?.base64||qr.qrcode?.base64Qr||null,code:qr.code||qr.qrcode?.code||null});
 }));
 // Reapply the existing webhook configuration without rotating its secret or reconnecting WhatsApp.
 app.post('/api/evolution/instances/:id/repair-webhook',auth,admin,safe(async(req,res)=>{
  const row=await query('SELECT name,webhook_secret_hash FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!row.rowCount)return res.sendStatus(404);
  const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution configuration incomplete'});
  const name=row.rows[0].name;
  const current=await remote(e,'/webhook/find/'+encodeURIComponent(name));
  const w=current.webhook||current,url=String(w.url||'');
  const prefix=e.origin+'/api/webhooks/evolution/';
  if(!url.startsWith(prefix))return res.status(409).json({error:'La URL del webhook no corresponde al dominio actual. No se modificó nada.'});
  const token=url.slice(prefix.length);
  if(!/^[a-f0-9]{64}$/i.test(token)||digest(token)!==row.rows[0].webhook_secret_hash)return res.status(409).json({error:'El secreto del webhook no coincide. No se modificó nada.'});
  await remote(e,'/webhook/set/'+encodeURIComponent(name),'POST',{webhook:{enabled:true,url,webhookByEvents:false,events:['MESSAGES_UPSERT','CONNECTION_UPDATE']}});
  const check=await remote(e,'/webhook/find/'+encodeURIComponent(name));
  const saved=check.webhook||check;
  const events=Array.isArray(saved.events)?saved.events:[];
  const eventOk=events.some(x=>String(x).toUpperCase().replace(/[.]/g,'_')==='MESSAGES_UPSERT');
  const valid=(saved.enabled===true||saved.enabled==='true')&&saved.url===url&&eventOk;
  console.info('Evolution webhook configuration reapplied',{instance:name,verified:valid,messagesUpsert:eventOk});
  res.json({updated:true,verified:valid,instance:name,messages_upsert_enabled:eventOk,notice:'Webhook reconfigurado con el mismo secreto. No se desconectó WhatsApp. Enviá un mensaje real para verificar la entrega.'});
 }));
 // Read-only diagnostic: checks whether Evolution itself exposes messages for this instance.
 app.get('/api/evolution/instances/:id/message-source-check',auth,admin,safe(async(req,res)=>{
  const found=await query('SELECT name FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!found.rowCount)return res.sendStatus(404);
  const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution API no está configurada'});
  const name=found.rows[0].name;
  const state=await remote(e,'/instance/connectionState/'+encodeURIComponent(name));
  let source={available:false,reason:'unknown'};
  const inspect=async(path,body)=>{try{const result=await remote(e,path,'POST',body);const entries=Array.isArray(result)?result:Array.isArray(result.messages?.records)?result.messages.records:Array.isArray(result.messages)?result.messages:Array.isArray(result.records)?result.records:Array.isArray(result.chats)?result.chats:[];return {available:true,sample_count:entries.length,has_message_id:entries.some(m=>Boolean(m.key?.id)),shape:Array.isArray(result)?'array':Array.isArray(result.messages?.records)?'messages.records':Array.isArray(result.messages)?'messages':Array.isArray(result.records)?'records':Array.isArray(result.chats)?'chats':'unknown',reported_total:result.messages?.total??result.total??result.count??null}}catch(err){return {available:false,reason:err.upstreamStatus?'upstream_http_'+err.upstreamStatus:'network_or_api_error'}}};
  source=await inspect('/chat/findMessages/'+encodeURIComponent(name),{where:{},page:1,offset:20});
  const chats=await inspect('/chat/findChats/'+encodeURIComponent(name),{});
  let webhook={available:false};
  try{const response=await remote(e,'/webhook/find/'+encodeURIComponent(name));const w=response.webhook||response;webhook={available:true,enabled:w.enabled===true||w.enabled==='true',messages_upsert_enabled:Array.isArray(w.events)&&w.events.some(x=>String(x).toUpperCase().replace(/[.]/g,'_')==='MESSAGES_UPSERT'),webhook_by_events:w.webhookByEvents===true};}catch(err){webhook={available:false,reason:err.upstreamStatus?'upstream_http_'+err.upstreamStatus:'network_or_api_error'}}
  const counts=await query("SELECT COUNT(*)::int AS conversations FROM conversations WHERE company_id=$1 AND channel='whatsapp' AND external_id LIKE $2",[req.user.company_id,name+':%']);
  res.json({instance:name,state:state.instance?.state||state.state||'unknown',evolution_message_source:source,evolution_chats:chats,webhook,crm_conversations:counts.rows[0].conversations,note:'Esta prueba no modifica ni sincroniza mensajes; solo verifica si Evolution puede consultarlos.'});
 }));
 // Synthetic delivery test: validates the public route and stored secret without creating chats.
 app.post('/api/evolution/instances/:id/test-webhook',auth,admin,safe(async(req,res)=>{
  const row=await query('SELECT name,webhook_secret_hash FROM crm_evolution_instances WHERE id=$1 AND company_id=$2'+instanceScope(req),instanceArgs(req,req.params.id,req.user.company_id));
  if(!row.rowCount)return res.sendStatus(404);
  const e=cfg();if(!ready(e))return res.sendStatus(503);
  const response=await remote(e,'/webhook/find/'+encodeURIComponent(row.rows[0].name));
  const w=response.webhook||response,url=String(w.url||'');
  const expected=e.origin+'/api/webhooks/evolution/';
  if(!url.startsWith(expected))return res.status(409).json({error:'La URL configurada no corresponde al dominio público del CRM'});
  const secret=url.slice(expected.length);
  if(!/^[a-f0-9]{64}$/i.test(secret)||digest(secret)!==row.rows[0].webhook_secret_hash)return res.status(409).json({error:'El secreto configurado no coincide'});
  let result;try{result=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({instance:row.rows[0].name,event:'crm.probe',data:{}}),signal:AbortSignal.timeout(12000),redirect:'manual'})}
  catch(err){return res.status(502).json({error:'No se pudo contactar la URL pública del webhook',detail:err.name})}
  const contentType=String(result.headers.get('content-type')||'').slice(0,80);
  const vercelId=Boolean(result.headers.get('x-vercel-id'));
  const receiverMarker=result.headers.get('x-alexandre-evolution-webhook')==='v1';
  const authHeader=String(result.headers.get('www-authenticate')||'').slice(0,100);
  const redirect=String(result.headers.get('location')||'');
  const responseText=await result.text().catch(()=> '');
  const vercelProtection=/vercel authentication|authentication required|deployment protection|vercel sso/i.test(responseText);
  let responseError=null,responseCode=null;
  try{const parsed=JSON.parse(responseText);if(parsed&&typeof parsed==='object'){responseError=typeof parsed.error==='string'?parsed.error.slice(0,120):typeof parsed.message==='string'?parsed.message.slice(0,120):null;responseCode=typeof parsed.code==='string'?parsed.code.slice(0,80):null}}catch{}
  // Never return raw upstream body, URL, tokens, or request headers.
  res.json({http_status:result.status,response_error:responseError,response_code:responseCode,reachable:result.status===200,content_type:contentType,vercel_edge:vercelId,receiver_reached:receiverMarker,vercel_protection_page:vercelProtection,auth_challenge:authHeader||null,redirect_to_login:/login|auth|sso/i.test(redirect),origin_host:new URL(e.origin).host,notice:'Prueba desde el servidor CRM; no verifica la entrega desde Evolution ni crea mensajes'});
 }));
 app.post('/api/webhooks/evolution/:secret',safe(async(req,res)=>{
 res.set('X-Alexandre-Evolution-Webhook','v1');
 console.info('Evolution webhook HTTP request received',{event:String(req.body?.event||'missing').slice(0,60)});
 const hash=digest(req.params.secret),found=process.env.TENANT_RLS_ENABLED==='true'?await query('SELECT * FROM public.crm_webhook_instance_by_hash($1)',[hash]):await query('SELECT id,company_id,name FROM crm_evolution_instances WHERE webhook_secret_hash=$1',[hash]);if(!found.rowCount){console.warn('Evolution webhook rejected: unknown secret hash');return res.sendStatus(403)}
 const inst=found.rows[0],payload=req.body;tenantContext.enterWith({companyId:inst.company_id});if(String(payload?.instance||payload?.instanceName||'')!==inst.name){console.warn('Evolution webhook instance mismatch',{expected:inst.name,received:typeof payload?.instance});return res.sendStatus(200)}
 const event=String(payload.event||payload.type||'').toLowerCase().replace(/_/g,'.');if(event==='connection.update'){const state=String(payload.data?.state||payload.data?.instance?.state||'unknown').slice(0,30);try{await recordConnection(inst.id,inst.company_id,state,'webhook')}catch(err){console.warn('Evolution connection event logging failed',err.code||err.message);await query('UPDATE crm_evolution_instances SET status=$2 WHERE id=$1',[inst.id,state])}return res.sendStatus(200)}
 if(event!=='messages.upsert'){if(/message/i.test(event))console.warn('Evolution unhandled message event',{event});return res.sendStatus(200)}
 console.info('Evolution message event received',{instance:inst.name,items:Array.isArray(payload.data)?payload.data.length:Array.isArray(payload.data?.messages)?payload.data.messages.length:1});
 for(const raw of Array.isArray(payload.data)?payload.data:(Array.isArray(payload.data?.messages)?payload.data.messages:[payload.data])){
 const item=raw?.message?.key?raw.message:raw;
 const key=item?.key||{},jid=String(key.remoteJid||'');
 // Evolution may supply a WhatsApp LID and a separate phone JID. Never treat a LID as a phone number.
 if(!key.id||jid.endsWith('@g.us')||jid==='status@broadcast'||jid.endsWith('@broadcast'))continue;
 const candidates=[key.remoteJid,key.remoteJidAlt,item?.remoteJidAlt,item?.participantAlt,item?.key?.participant,item?.sender].filter(x=>typeof x==='string');
 const phoneJid=candidates.find(x=>/^\d{8,15}@s\.whatsapp\.net$/.test(x));
 const lidJid=candidates.find(x=>/^\d{5,25}@lid$/.test(x));
 if(!phoneJid&&!lidJid){console.warn('Evolution inbound skipped: unsupported sender JID', {instance:inst.name,jidType:jid.split('@')[1]||'missing'});continue}
 // Keep LID-only chats instead of silently dropping them. A LID is NOT a telephone number.
 const phone=phoneJid?phoneJid.split('@')[0]:'lid:'+lidJid.split('@')[0];
 const external=inst.name+':'+key.id;
 const dup=await query('SELECT m.conversation_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.external_id=$1 AND c.company_id=$2',[external,inst.company_id]);
 if(dup.rowCount){const dupBody=item.message?.conversation||item.message?.extendedTextMessage?.text||'';const routing=await routeInboundByArea({companyId:inst.company_id,conversationId:dup.rows[0].conversation_id,text:key.fromMe===true?'':String(dupBody),botText:key.fromMe===true?String(dupBody):''},query);if(key.fromMe===true)await derivationNoticeEvolution(inst,dup.rows[0].conversation_id,phone,String(dupBody),routing);continue}
 let c=await query('SELECT id FROM contacts WHERE company_id=$1 AND phone=$2 LIMIT 1',[inst.company_id,phone]);
 if(!c.rowCount)c=await query("INSERT INTO contacts(company_id,name,phone,source) VALUES($1,$2,$3,'whatsapp') RETURNING id",[inst.company_id,String(item.pushName||phone).slice(0,200),phone]);
 let conv=await query("SELECT id FROM conversations WHERE company_id=$1 AND channel='whatsapp' AND external_id=$2 LIMIT 1",[inst.company_id,inst.name+':'+phone]);
 if(!conv.rowCount){
  conv=await query("INSERT INTO conversations(company_id,contact_id,channel,external_id) VALUES($1,$2,'whatsapp',$3) RETURNING id",[inst.company_id,c.rows[0].id,inst.name+':'+phone]);
  // Route newly created chats to the assigned instance owner. Round Robin is only a fallback.
  const assigned=await query('SELECT owner_user_id FROM crm_evolution_instances WHERE id=$1 AND company_id=$2',[inst.id,inst.company_id]);
  if(assigned.rows[0]?.owner_user_id){await query('UPDATE conversations SET assignee_id=$2 WHERE id=$1 AND company_id=$3',[conv.rows[0].id,assigned.rows[0].owner_user_id,inst.company_id])}
  else try{await query('SELECT public.crm_assign_round_robin($1,$2)',[inst.company_id,conv.rows[0].id])}
  catch(err){console.error('Round Robin assignment failed',err.code||err.message)}
 }
 const m=item.message||{},unwrapped=m.ephemeralMessage?.message||m.viewOnceMessage?.message||m,body=unwrapped.conversation||unwrapped.extendedTextMessage?.text||unwrapped.imageMessage?.caption||unwrapped.videoMessage?.caption||('[WhatsApp '+String(item.messageType||'media')+']');
 // Persist incoming WhatsApp images, videos and voice notes for inline chat playback.
 let mediaMarker='',mediaCaption='';
 const inboundType=unwrapped.imageMessage?'image':unwrapped.videoMessage?'video':unwrapped.audioMessage?'audio':unwrapped.documentMessage?'document':null;
 if(inboundType){
  try{
   const payload=unwrapped[inboundType+'Message'];
   const supplied=item.message?.base64||item.base64||null;
   const mediaResult=supplied?{base64:supplied,mimetype:payload.mimetype}:await remote(cfg(),'/chat/getBase64FromMediaMessage/'+encodeURIComponent(inst.name),'POST',{message:{key,message:unwrapped,messageType:inboundType+'Message'},convertToMp4:false});
   const encoded=String(mediaResult.base64||mediaResult.data?.base64||'').replace(/^data:[^;]+;base64,/,'');
   const mime=String(mediaResult.mimetype||unwrapped[inboundType+'Message'].mimetype||'').split(';')[0].toLowerCase();
   const bytes=Buffer.from(encoded,'base64');
   const signatures={
    'image/jpeg':bytes[0]===255&&bytes[1]===216,
    'image/png':bytes.subarray(0,4).equals(Buffer.from([137,80,78,71])),
    'image/webp':bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP',
    'video/mp4':bytes.toString('ascii',4,8)==='ftyp',
    'audio/ogg':bytes.subarray(0,4).toString()==='OggS',
    'audio/webm':bytes.subarray(0,4).equals(Buffer.from([26,69,223,163])),
    'audio/mp4':bytes.toString('ascii',4,8)==='ftyp',
    'audio/mpeg':bytes.subarray(0,3).toString()==='ID3'||bytes[0]===255,
    'application/pdf':bytes.subarray(0,5).toString()==='%PDF-'
   };
   const allowed=inboundType==='image'?mime.startsWith('image/'):inboundType==='video'?mime.startsWith('video/'):inboundType==='document'?mime==='application/pdf':mime.startsWith('audio/');
   const max=inboundType==='video'?32*1024*1024:8*1024*1024;
   if(allowed&&signatures[mime]&&bytes.length>0&&bytes.length<=max){
    const extension={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','video/mp4':'mp4','audio/ogg':'ogg','audio/webm':'webm','audio/mp4':'m4a','audio/mpeg':'mp3','application/pdf':'pdf'}[mime];
    const name=inboundType==='document'?(String(payload.fileName||payload.filename||'documento-recibido.pdf').replace(/[^a-zA-Z0-9._ -]/g,'_').slice(0,120).replace(/\.pdf$/i,'')+'.pdf'):(inboundType+'-recibido.'+extension);
    const stored=await query("INSERT INTO crm_chat_media(company_id,conversation_id,mime,filename,content,status,size_bytes) VALUES($1,$2,$3,$4,$5,'ready',$6) RETURNING id",[inst.company_id,conv.rows[0].id,mime,name,bytes,bytes.length]);
    mediaMarker='[CRM_MEDIA:'+inboundType+':/api/conversations/'+conv.rows[0].id+'/media/'+stored.rows[0].id+':'+name+']';
    mediaCaption=inboundType==='audio'?'🎤 Mensaje de voz':String(payload.caption||'').slice(0,2000);
   }else console.warn('Evolution inbound media rejected',{type:inboundType,mime,size:bytes.length});
  }catch(err){console.warn('Evolution inbound media unavailable',{instance:inst.name,type:inboundType,error:err?.message||'unknown'})}
 }
 const direction=key.fromMe===true?'outbound':'inbound';
 const saved=await query("INSERT INTO messages(conversation_id,direction,body,external_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",[conv.rows[0].id,direction,mediaMarker?((mediaCaption?mediaCaption+'\n':'')+mediaMarker):String(body).slice(0,10000),external]);
 if(saved.rowCount){await query('UPDATE conversations SET unread_count=unread_count+$2,updated_at=now() WHERE id=$1',[conv.rows[0].id,direction==='inbound'?1:0]);console.info('Evolution message stored',{instance:inst.name,direction});const routing=await routeInboundByArea({companyId:inst.company_id,conversationId:conv.rows[0].id,text:direction==='inbound'?String(body):'',botText:direction==='outbound'?String(body):''},query);if(direction==='outbound')await derivationNoticeEvolution(inst,conv.rows[0].id,phone,String(body),routing)}
 }res.sendStatus(200);
 }));
 // Shared chunked-upload mime allowlist. Expanded document/video/audio
 // kinds are KNJ-only at finish time: Evolution finish rejects them with a
 // clear error below, its current send path is otherwise untouched.
 const mediaTypes={'application/pdf':'document','image/jpeg':'image','image/png':'image','image/webp':'image','image/gif':'image','audio/mpeg':'audio','audio/ogg':'audio','audio/mp4':'audio','audio/webm':'audio','audio/wav':'audio','video/mp4':'video','video/webm':'video','video/quicktime':'video','application/msword':'document','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'document','application/vnd.ms-excel':'document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'document','application/vnd.ms-powerpoint':'document','application/vnd.openxmlformats-officedocument.presentationml.presentation':'document','text/plain':'document','text/csv':'document','application/zip':'document'};
 const mediaUuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
 app.get('/api/public/chat-media/:id',safe(async(req,res)=>{
  if(!mediaUuid(req.params.id))return res.sendStatus(404);
  if(!mediaAuthorized(req,'chat'))return res.sendStatus(404);
  const x=await query('SELECT * FROM public.crm_public_chat_media($1)',[req.params.id]);if(!x.rowCount)return res.sendStatus(404);
  const m=x.rows[0];res.set('Content-Type',m.mime);res.set('Content-Disposition','inline; filename="'+m.filename.replace(/[^a-zA-Z0-9._-]/g,'_')+'"');res.set('X-Content-Type-Options','nosniff');res.set('Cache-Control',process.env.CRM_MEDIA_REQUIRE_SIGNATURE==='true'?'private,no-store':'public,max-age=86400');res.send(m.content);
 }));
 app.get('/api/conversations/:id/media/:mediaId',auth,safe(async(req,res)=>{
  if(!mediaUuid(req.params.id)||!mediaUuid(req.params.mediaId))return res.sendStatus(404);
  const args=[req.params.id,req.params.mediaId,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])];
  const m=await query("SELECT f.mime,f.content FROM crm_chat_media f JOIN conversations c ON c.id=f.conversation_id WHERE c.id=$1 AND f.id=$2 AND c.company_id=$3 AND f.company_id=$3 AND f.status='ready'"+(req.user.role==='agent'?' AND c.assignee_id=$4':''),args);
  if(!m.rowCount)return res.sendStatus(404);
  const content=m.rows[0].content,range=mediaRange(req.headers.range,content.length);
  res.set('Content-Type',m.rows[0].mime);res.set('Content-Disposition','inline');res.set('X-Content-Type-Options','nosniff');res.set('Cache-Control','private,no-store');res.set('Accept-Ranges','bytes');
  if(range===false){res.set('Content-Range','bytes */'+content.length);return res.sendStatus(416)}
  const payload=range?content.subarray(range.start,range.end+1):content;
  res.set('Content-Length',payload.length);
  if(range){res.set('Content-Range','bytes '+range.start+'-'+range.end+'/'+content.length);res.status(206)}
  res.end(req.method==='HEAD'?undefined:payload);
 }));
 app.get('/api/chat-media',auth,safe(async(req,res)=>{if(req.user.role==='agent')return res.sendStatus(403);const x=await query("SELECT id,filename,mime,COALESCE(NULLIF(size_bytes,0),octet_length(content))::bigint AS size_bytes,created_at,status FROM crm_chat_media WHERE company_id=$1 ORDER BY created_at DESC LIMIT 200",[req.user.company_id]);res.json(x.rows)}));
 app.delete('/api/chat-media/:id',auth,safe(async(req,res)=>{if(!['owner','manager'].includes(req.user.role)&&req.actionPermissions?.['inventory.files_manage']!==true)return res.sendStatus(403);if(!mediaUuid(req.params.id))return res.sendStatus(404);const x=await query('DELETE FROM crm_chat_media WHERE id=$1 AND company_id=$2 RETURNING id',[req.params.id,req.user.company_id]);if(!x.rowCount)return res.sendStatus(404);res.json({deleted:true})}));
 app.post('/api/conversations/:id/media-start',auth,safe(async(req,res)=>{
  const {mime,filename}=req.body||{};if(!mediaTypes[mime])return res.status(400).json({error:'Formato no admitido'});
  const args=[req.params.id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])];
  const c=await query("SELECT id FROM conversations WHERE id=$1 AND company_id=$2 AND channel='whatsapp'"+(req.user.role==='agent'?' AND assignee_id=$3':''),args);if(!c.rowCount)return res.sendStatus(404);
  const name=String(filename||'archivo').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,120)||'archivo';
  const x=await query("INSERT INTO crm_chat_media(company_id,conversation_id,uploaded_by,mime,filename,content,status) VALUES($1,$2,$3,$4,$5,$6,'uploading') RETURNING id",[req.user.company_id,req.params.id,req.user.id,mime,name,Buffer.alloc(0)]);
  res.status(201).json({id:x.rows[0].id});
 }));
 app.post('/api/conversations/:id/media-chunk/:mediaId',auth,safe(async(req,res)=>{
  if(!mediaUuid(req.params.mediaId))return res.sendStatus(404);
  const {data,offset}=req.body||{};if(typeof data!=='string'||data.length>800000||!/^[A-Za-z0-9+/]+={0,2}$/.test(data)||!Number.isSafeInteger(offset)||offset<0)return res.status(400).json({error:'Bloque inválido'});
  const bytes=Buffer.from(data,'base64');if(!bytes.length||bytes.length>512*1024)return res.status(400).json({error:'Bloque demasiado grande'});
  if(offset+bytes.length>32*1024*1024)return res.status(413).json({error:'El archivo supera el máximo de 32 MB'});
  const x=await query("UPDATE crm_chat_media SET content=content || $1::bytea,size_bytes=size_bytes+$2 WHERE id=$3 AND company_id=$4 AND conversation_id=$5 AND uploaded_by=$6 AND status='uploading' AND size_bytes=$7 RETURNING size_bytes",[bytes,bytes.length,req.params.mediaId,req.user.company_id,req.params.id,req.user.id,offset]);
  if(!x.rowCount)return res.status(409).json({error:'Carga interrumpida o bloque fuera de orden'});res.json({size_bytes:Number(x.rows[0].size_bytes)});
 }));
 app.post('/api/conversations/:id/media-finish/:mediaId',auth,safe(async(req,res)=>{
  if(!mediaUuid(req.params.mediaId))return res.sendStatus(404);
  const x=await query("SELECT id,mime,filename,content FROM crm_chat_media WHERE id=$1 AND company_id=$2 AND conversation_id=$3 AND uploaded_by=$4 AND status='uploading'",[req.params.mediaId,req.user.company_id,req.params.id,req.user.id]);if(!x.rowCount)return res.sendStatus(404);
  const m=x.rows[0],bytes=m.content;
  const signatures={'application/pdf':bytes.subarray(0,5).toString()==='%PDF-','image/jpeg':bytes[0]===255&&bytes[1]===216,'image/png':bytes.subarray(0,4).equals(Buffer.from([137,80,78,71])),'image/webp':bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP','audio/mpeg':bytes.subarray(0,3).toString()==='ID3'||bytes[0]===255&&[0xfb,0xf3,0xf2].includes(bytes[1]),'audio/ogg':bytes.subarray(0,4).toString()==='OggS','audio/mp4':bytes.toString('ascii',4,8)==='ftyp','audio/webm':bytes.subarray(0,4).equals(Buffer.from([26,69,223,163])),'video/mp4':bytes.toString('ascii',4,8)==='ftyp'};
  if(!bytes.length||!signatures[m.mime])return res.status(400).json({error:'Archivo vacío, inválido o formato no admitido por Evolution (ese formato solo va por KNJ BOT CLOUD)'});
  const convArgs=[req.params.id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])];
  const c=await query('SELECT external_id FROM conversations WHERE id=$1 AND company_id=$2'+(req.user.role==='agent'?' AND assignee_id=$3':''),convArgs);
  if(!c.rowCount)return res.sendStatus(404);
  const match=/^(crm-[a-z0-9-]{3,50}):(\d{8,15}|lid:\d{5,25})$/.exec(c.rows[0]?.external_id||'');
  if(!match||match[2].startsWith('lid:'))return res.status(409).json({error:'WhatsApp sin número verificado'});
  const e=cfg();if(!ready(e)||!e.origin.startsWith('https://'))return res.status(503).json({error:'Evolution API o URL pública HTTPS no configurada'});
  const url=e.origin+signedMediaPath('chat',m.id);
  const caption=String(req.body?.caption||'').slice(0,1000);
  const mediaBody=(caption?caption+'\n':'')+'[CRM_MEDIA:'+mediaTypes[m.mime]+':/api/conversations/'+req.params.id+'/media/'+m.id+':'+m.filename+']';
  // Store the attachment in the chat before contacting Evolution. An upstream timeout
  // does not prove delivery failed; do not silently hide a potentially delivered video.
  const pending=await query("INSERT INTO messages(conversation_id,sender_id,direction,body) VALUES($1,$2,'outbound',$3) RETURNING *",[req.params.id,req.user.id,'⏳ Envío pendiente de confirmación\n'+mediaBody]);
  await query("UPDATE crm_chat_media SET status='ready' WHERE id=$1 AND company_id=$2",[m.id,req.user.company_id]);
  await query('UPDATE conversations SET updated_at=now() WHERE id=$1',[req.params.id]);
  let sent;
  try{
   sent=m.mime.startsWith('audio/')
    ?await remote(e,'/message/sendWhatsAppAudio/'+encodeURIComponent(match[1]),'POST',{number:match[2],audio:url},45000)
    :await remote(e,'/message/sendMedia/'+encodeURIComponent(match[1]),'POST',{number:match[2],mediatype:mediaTypes[m.mime],mimetype:m.mime,media:url,fileName:m.filename,caption},45000);
  }catch(err){
   const uncertain=err.phase==='network';
   const label=uncertain?'⚠️ Envío sin confirmar (verificar en WhatsApp antes de reenviar)':'❌ Evolution rechazó el archivo';
   await query("UPDATE messages SET body=$2 WHERE id=$1",[pending.rows[0].id,label+'\n'+mediaBody]);
   return res.status(uncertain?202:502).json({message_id:pending.rows[0].id,delivery_status:uncertain?'unknown':'failed',error:uncertain?'Evolution no confirmó la entrega. El archivo se conserva en el chat; comprobá WhatsApp antes de volver a enviarlo.':err.message});
  }
  const external=sent.key?.id?match[1]+':'+sent.key.id:null;
  const updated=await query("UPDATE messages SET body=$2,external_id=$3 WHERE id=$1 RETURNING *",[pending.rows[0].id,mediaBody,external]);
  res.status(201).json(updated.rows[0]);
 }));
 app.post('/api/conversations/:id/evolution-media',auth,safe(async(req,res)=>{
  const {mime,data,filename,caption=''}=req.body||{};
  if(!mediaTypes[mime]||typeof data!=='string'||data.length>11000000||!/^[A-Za-z0-9+/]+={0,2}$/.test(data)||typeof caption!=='string'||caption.length>1000)return res.status(400).json({error:'Archivo inválido. PDF, foto, audio o video, máximo 8 MB.'});
  const bytes=Buffer.from(data,'base64');if(!bytes.length||bytes.length>8*1024*1024)return res.status(400).json({error:'Archivo supera 8 MB'});
  const signatures={'application/pdf':bytes.subarray(0,5).toString()==='%PDF-','image/jpeg':bytes[0]===255&&bytes[1]===216,'image/png':bytes.subarray(0,4).equals(Buffer.from([137,80,78,71])),'image/webp':bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP','audio/mpeg':bytes.subarray(0,3).toString()==='ID3'||bytes[0]===255&&[0xfb,0xf3,0xf2].includes(bytes[1]),'audio/ogg':bytes.subarray(0,4).toString()==='OggS','audio/mp4':bytes.toString('ascii',4,8)==='ftyp','audio/webm':bytes.subarray(0,4).equals(Buffer.from([26,69,223,163])),'video/mp4':bytes.toString('ascii',4,8)==='ftyp'};
  if(!signatures[mime])return res.status(400).json({error:'El contenido no coincide con el tipo de archivo'});
  const args=[req.params.id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])];
  const c=await query("SELECT external_id FROM conversations WHERE id=$1 AND company_id=$2 AND channel='whatsapp'"+(req.user.role==='agent'?' AND assignee_id=$3':''),args);
  if(!c.rowCount)return res.sendStatus(404);
  const match=/^(crm-[a-z0-9-]{3,50}):(\d{8,15}|lid:\d{5,25})$/.exec(c.rows[0].external_id||'');
  if(!match||match[2].startsWith('lid:'))return res.status(409).json({error:'Conversación sin número WhatsApp verificado'});
  const inst=await query('SELECT id FROM crm_evolution_instances WHERE company_id=$1 AND name=$2',[req.user.company_id,match[1]]);
  if(!inst.rowCount)return res.sendStatus(403);
  const e=cfg();if(!ready(e))return res.status(503).json({error:'Evolution API no está configurada'});
  const safeName=String(filename||'archivo').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,120)||'archivo';
  const origin=e.origin;if(!origin.startsWith('https://'))return res.status(503).json({error:'PUBLIC_APP_URL HTTPS requerido'});
  const row=await query("INSERT INTO crm_chat_media(company_id,conversation_id,mime,filename,content,status,size_bytes) VALUES($1,$2,$3,$4,$5,'ready',$6) RETURNING id",[req.user.company_id,req.params.id,mime,safeName,bytes,bytes.length]);
  const url=origin+signedMediaPath('chat',row.rows[0].id);
  let sent;
  try{sent=mime.startsWith('audio/')?await remote(e,'/message/sendWhatsAppAudio/'+encodeURIComponent(match[1]),'POST',{number:match[2],audio:bytes.toString('base64')}):await remote(e,'/message/sendMedia/'+encodeURIComponent(match[1]),'POST',{number:match[2],mediatype:mediaTypes[mime],mimetype:mime,media:bytes.toString('base64'),fileName:safeName,caption:caption.trim()})}
  catch(err){return res.status(502).json({error:'Evolution rechazó el archivo: '+err.message})}
  const body=(caption.trim()?caption.trim()+'\n':'')+'[CRM_MEDIA:'+mediaTypes[mime]+':/api/conversations/'+req.params.id+'/media/'+row.rows[0].id+':'+safeName+']';
  const x=await query("INSERT INTO messages(conversation_id,sender_id,direction,body,external_id) VALUES($1,$2,'outbound',$3,$4) ON CONFLICT DO NOTHING RETURNING *",[req.params.id,req.user.id,body,sent.key?.id?match[1]+':'+sent.key.id:null]);
  await query('UPDATE conversations SET updated_at=now() WHERE id=$1',[req.params.id]);
  res.status(201).json(x.rows[0]||{sent:true});
 }));
 app.post('/api/conversations/:id/evolution-send',auth,safe(async(req,res)=>{
  let activeProvider='evolution';
  try{const r=await query('SELECT provider FROM public.crm_whatsapp_provider_settings WHERE company_id=$1',[req.user.company_id]);activeProvider=r.rows[0]?.provider||'evolution'}catch(e){if(e.code!=='42P01'||!/crm_whatsapp_provider_settings/.test(String(e.message||'')))throw e}
  if(activeProvider!=='evolution')return res.status(409).json({error:'Evolution API no es el proveedor activo.'});
 const body=req.body?.body;if(typeof body!=='string'||!body.trim()||body.length>4096)return res.status(400).json({error:'Invalid message'});
 const args=[req.params.id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])];
 const c=await query("SELECT external_id FROM conversations WHERE id=$1 AND company_id=$2 AND channel='whatsapp'"+(req.user.role==='agent'?' AND assignee_id=$3':''),args);if(!c.rowCount)return res.sendStatus(404);
 const match=/^(crm-[a-z0-9-]{3,50}):(\d{8,15}|lid:\d{5,25})$/.exec(c.rows[0].external_id||'');if(!match)return res.status(409).json({error:'Conversation not linked to an Evolution instance'});
 const inst=await query('SELECT id FROM crm_evolution_instances WHERE company_id=$1 AND name=$2',[req.user.company_id,match[1]]);if(!inst.rowCount)return res.sendStatus(403);
 const e=cfg();if(!ready(e))return res.sendStatus(503);
 if(match[2].startsWith('lid:'))return res.status(409).json({error:'This chat uses a WhatsApp LID without a verified phone number. Reply requires resolving its phone JID first.'});
 const signed=signHumanMessage(body,req.user.name);
 const sent=await remote(e,'/message/sendText/'+encodeURIComponent(match[1]),'POST',{number:match[2],text:signed});
 const x=await query("INSERT INTO messages(conversation_id,sender_id,direction,body,external_id) VALUES($1,$2,'outbound',$3,$4) ON CONFLICT DO NOTHING RETURNING *",[req.params.id,req.user.id,signed,sent.key?.id?match[1]+':'+sent.key.id:null]);
 const {markHumanReply}=await import('./human-takeover.js');await markHumanReply({companyId:req.user.company_id,conversationId:req.params.id,userId:req.user.id},query);
 await query('UPDATE conversations SET updated_at=now() WHERE id=$1',[req.params.id]);
 res.status(201).json(x.rows[0]||{sent:true,external_id:sent.key?.id?match[1]+':'+sent.key.id:null});
 }));
}
