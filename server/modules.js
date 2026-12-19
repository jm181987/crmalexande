import {Router} from 'express';
import {query} from './db.js';
import {ensureFollowupSchema,isMissingSchema,FOLLOWUP_SQL_HINT} from './followup-automation.js';
import {automationEngineStatus} from './engine-status.js';
const safe=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
// Automatizaciones (seguimiento por inactividad) must degrade, not 500,
// when crm_automation_rules is missing: repair once, else [] / 503 + SQL.
const automationQuery=async(fn)=>{try{return await fn()}catch(e){if(!isMissingSchema(e))throw e;if(await ensureFollowupSchema(query)){try{return await fn()}catch(e2){if(!isMissingSchema(e2))throw e2}}throw Object.assign(new Error(FOLLOWUP_SQL_HINT),{status:503,code:'FOLLOWUP_SQL_PENDING'})}};
const automationRoute=fn=>safe(async(req,res)=>{try{await fn(req,res)}catch(e){if(e?.status===503)return res.status(503).json({error:e.message,code:e.code});throw e}});
const valid=s=>typeof s==='string'&&s.trim().length>0;
const permittedFor=key=>(req,res,next)=>['owner','manager'].includes(req.user.role)||req.actionPermissions?.[key]===true?next():res.status(403).json({error:'Forbidden',code:'USER_ACTION_PERMISSION_DENIED',permission:key});
export function registerModuleRoutes(app,auth){
 const r=Router();r.use(auth);
 r.get('/reports',safe(async(req,res)=>{
 const c=req.user.company_id,scope=req.user.role==='agent'?' AND owner_id=$2':'',contactScope=req.user.role==='agent'?' AND (owner_id=$2 OR EXISTS(SELECT 1 FROM conversations cv WHERE cv.contact_id=contacts.id AND cv.company_id=contacts.company_id AND cv.assignee_id=$2))':'',args=req.user.role==='agent'?[c,req.user.id]:[c];
 const [contacts,deals,tasks,appointments,stages,agents]=await Promise.all([
 query('SELECT count(*)::int n,coalesce(source,\'Unknown\') source FROM contacts WHERE company_id=$1'+contactScope+' GROUP BY source ORDER BY n DESC',args),
 query('SELECT status,count(*)::int n,coalesce(sum(value),0)::float amount FROM opportunities WHERE company_id=$1 AND deleted_at IS NULL'+scope+' GROUP BY status',args),
 query('SELECT completed,count(*)::int n FROM tasks WHERE company_id=$1'+scope+' GROUP BY completed',args),
 query('SELECT count(*)::int n FROM appointments WHERE company_id=$1'+scope+' AND start_at>=now() AND status=\'scheduled\'',args),
 query('SELECT s.name,count(o.id)::int n,coalesce(sum(o.value),0)::float amount FROM stages s JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN opportunities o ON o.stage_id=s.id AND o.company_id=$1'+(req.user.role==='agent'?' AND o.owner_id=$2':'')+' WHERE p.company_id=$1 GROUP BY s.id,s.name,s.position ORDER BY s.position',args),
 query('SELECT u.name,count(o.id)::int deals,coalesce(sum(o.value) FILTER (WHERE o.status=\'won\'),0)::float won FROM users u LEFT JOIN opportunities o ON o.owner_id=u.id AND o.company_id=$1 WHERE u.company_id=$1'+(req.user.role==='agent'?' AND u.id=$2':'')+' GROUP BY u.id,u.name ORDER BY won DESC',args)
 ]);res.json({contacts:contacts.rows,deals:deals.rows,tasks:tasks.rows,appointments:appointments.rows[0].n,stages:stages.rows,agents:agents.rows});
 }));
 r.get('/automation-rules',safe(async(req,res)=>{const engine=automationEngineStatus();try{const x=await automationQuery(()=>query('SELECT * FROM crm_automation_rules WHERE company_id=$1 ORDER BY created_at DESC',[req.user.company_id]));res.json({rules:x.rows,engine})}catch(e){if(e?.status===503)return res.json({rules:[],engine,schema_missing:true});throw e}}));
 r.post('/automation-rules',automationRoute(async(req,res)=>{
  const {name,trigger_event='manual',action_type='create_task',config={}}=req.body||{};
  if(!valid(name)||name.length>150||!['manual','contact_inactive','opportunity_status'].includes(trigger_event)||action_type!=='create_task'||!config||typeof config!=='object'||Array.isArray(config))return res.status(400).json({error:'Invalid rule'});
  if(trigger_event!=='manual'&&(!Number.isInteger(config.days)||config.days<1||config.days>365||(config.tag!==undefined&&(typeof config.tag!=='string'||config.tag.length>100))))return res.status(400).json({error:'Invalid inactivity configuration'});
  if(trigger_event==='opportunity_status'&&!['open','won','lost','abandoned'].includes(config.status))return res.status(400).json({error:'Invalid opportunity status'});
  const safeConfig=trigger_event!=='manual'?{days:config.days,...(config.tag?{tag:config.tag}:{}),...(trigger_event==='opportunity_status'?{status:config.status}:{})}:{};
  const x=await automationQuery(()=>query('INSERT INTO crm_automation_rules(company_id,name,trigger_event,action_type,config) VALUES($1,$2,$3,$4,$5) RETURNING *',[req.user.company_id,name.trim(),trigger_event,action_type,JSON.stringify(safeConfig)]));
  res.status(201).json(x.rows[0]);
 }));
 r.patch('/automation-rules/:id',automationRoute(async(req,res)=>{if(typeof req.body.enabled!=='boolean')return res.status(400).json({error:'Invalid status'});const x=await automationQuery(()=>query('UPDATE crm_automation_rules SET enabled=$3 WHERE id=$1 AND company_id=$2 RETURNING *',[req.params.id,req.user.company_id,req.body.enabled]));if(!x.rowCount)return res.sendStatus(404);res.json(x.rows[0])}));
 r.delete('/automation-rules/:id',automationRoute(async(req,res)=>{const x=await automationQuery(()=>query('DELETE FROM crm_automation_rules WHERE id=$1 AND company_id=$2 RETURNING id',[req.params.id,req.user.company_id]));if(!x.rowCount)return res.sendStatus(404);res.json({ok:true})}));
 r.get('/campaigns',safe(async(req,res)=>{const x=await query('SELECT * FROM crm_campaigns WHERE company_id=$1 ORDER BY created_at DESC',[req.user.company_id]);res.json(x.rows)}));
 r.post('/campaigns',safe(async(req,res)=>{const {name,channel='whatsapp',content='',template_name=null}=req.body;if(!valid(name)||!['whatsapp','email','sms'].includes(channel)||typeof content!=='string'||content.length>10000||(channel==='email'&&/^\s*</.test(content)&&(/<\s*(script|iframe|object|embed|form|svg|meta|base)\b/i.test(content)||/\bon[a-z]+\s*=/i.test(content)||/javascript\s*:/i.test(content))))return res.status(400).json({error:'Invalid or unsafe campaign HTML'});const x=await query('INSERT INTO crm_campaigns(company_id,name,channel,content,template_name) VALUES($1,$2,$3,$4,$5) RETURNING *',[req.user.company_id,name.trim(),channel,content,template_name]);res.status(201).json(x.rows[0])}));
 r.delete('/campaigns/:id',safe(async(req,res)=>{try{const x=await query('DELETE FROM crm_campaigns WHERE id=$1 AND company_id=$2 RETURNING id',[req.params.id,req.user.company_id]);if(!x.rowCount)return res.sendStatus(404);res.json({ok:true})}catch(e){if(e?.code==='23503')return res.status(409).json({error:'La campaña tiene envíos registrados; pausala en vez de eliminarla'});throw e}}));
 r.get('/integrations',safe(async(req,res)=>{try{const x=await query('SELECT provider,status,config,updated_at FROM crm_integrations WHERE company_id=$1 ORDER BY provider',[req.user.company_id]);res.json(x.rows)}catch(e){if(e?.code==='42P01')return res.json([]);throw e}}));
 r.post('/integrations',permittedFor('settings.integrations'),safe(async(req,res)=>{const {provider,config={}}=req.body;if(!['whatsapp','instagram','messenger','email','sms','google_calendar','outlook_calendar','meta_ads','google_ads','google_reviews'].includes(provider)||!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(k=>/secret|token|password|key/i.test(k)))return res.status(400).json({error:'Invalid provider or secret configuration'});const x=await query("INSERT INTO crm_integrations(company_id,provider,status,config) VALUES($1,$2,'disconnected',$3) ON CONFLICT(company_id,provider) DO UPDATE SET config=EXCLUDED.config,updated_at=now() RETURNING provider,status,config",[req.user.company_id,provider,JSON.stringify(config)]);res.json(x.rows[0])}));
 r.get('/ai-provider',safe(async(req,res)=>{
  const result=await query("SELECT status,config,updated_at FROM crm_integrations WHERE company_id=$1 AND provider='ai_reception_cloud'",[req.user.company_id]);
  const row=result.rows[0];
  const config=row?.config||{};
  res.json({status:row?.status||'disconnected',workspace_id:config.workspace_id||'',bot_id:config.bot_id||'',connection_strategy:'preserve_evolution',qr_owner:'evolution',automatic_replies:false,session_sharing_verified:false,updated_at:row?.updated_at||null});
 }));
 r.put('/ai-provider',permittedFor('ai.configure'),safe(async(req,res)=>{
  const {workspace_id='',bot_id=''}=req.body||{};
  if(typeof workspace_id!=='string'||typeof bot_id!=='string'||workspace_id.length>120||bot_id.length>120||!/^[-_a-zA-Z0-9]*$/.test(workspace_id)||!/^[-_a-zA-Z0-9]*$/.test(bot_id))return res.status(400).json({error:'Invalid BuilderBot identifiers'});
  const config={workspace_id:workspace_id.trim(),bot_id:bot_id.trim(),connection_strategy:'preserve_evolution'};
  await query("INSERT INTO crm_integrations(company_id,provider,status,config) VALUES($1,'ai_reception_cloud','disconnected',$2) ON CONFLICT(company_id,provider) DO UPDATE SET status='disconnected',config=EXCLUDED.config,updated_at=now()",[req.user.company_id,JSON.stringify(config)]);
  res.json({status:'disconnected',...config,qr_owner:'evolution',automatic_replies:false,session_sharing_verified:false});
 }));
 r.get('/ai-settings',safe(async(req,res)=>{try{const x=await query('SELECT * FROM crm_ai_settings WHERE company_id=$1',[req.user.company_id]);res.json(x.rows[0]||{mode:'off',instructions:'',handoff_enabled:true})}catch(e){if(e?.code==='42P01'||e?.code==='42703')return res.json({mode:'off',instructions:'',handoff_enabled:true});throw e}}));
 r.put('/ai-settings',permittedFor('ai.configure'),safe(async(req,res)=>{const {mode='off',instructions='',handoff_enabled=true}=req.body;if(!['off','suggest','auto'].includes(mode)||typeof instructions!=='string'||instructions.length>10000||typeof handoff_enabled!=='boolean')return res.status(400).json({error:'Invalid settings'});const x=await query('INSERT INTO crm_ai_settings(company_id,mode,instructions,handoff_enabled) VALUES($1,$2,$3,$4) ON CONFLICT(company_id) DO UPDATE SET mode=EXCLUDED.mode,instructions=EXCLUDED.instructions,handoff_enabled=EXCLUDED.handoff_enabled,updated_at=now() RETURNING *',[req.user.company_id,mode,instructions,handoff_enabled]);res.json(x.rows[0])}));
 r.get('/knowledge',safe(async(req,res)=>{try{const x=await query('SELECT * FROM crm_knowledge WHERE company_id=$1 ORDER BY created_at DESC',[req.user.company_id]);res.json(x.rows)}catch(e){if(e?.code==='42P01')return res.json([]);throw e}}));
 r.post('/knowledge',permittedFor('ai.knowledge_manage'),safe(async(req,res)=>{const {title,url=null,content=''}=req.body;if(!valid(title)||typeof content!=='string'||content.length>50000||(url&&(!/^https:\/\//.test(url)||url.length>2000)))return res.status(400).json({error:'Invalid document'});const x=await query('INSERT INTO crm_knowledge(company_id,title,url,content) VALUES($1,$2,$3,$4) RETURNING *',[req.user.company_id,title.trim(),url,content]);res.status(201).json(x.rows[0])}));
 r.put('/knowledge/:id',permittedFor('ai.knowledge_manage'),safe(async(req,res)=>{
  const {title,url=null,content=''}=req.body||{};
  if(!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(req.params.id)||!valid(title)||title.length>180||typeof content!=='string'||content.length>50000||(url&&(typeof url!=='string'||!/^https:\/\//.test(url)||url.length>2000)))return res.status(400).json({error:'Invalid document'});
  const x=await query('UPDATE crm_knowledge SET title=$3,url=$4,content=$5 WHERE id=$1 AND company_id=$2 RETURNING *',[req.params.id,req.user.company_id,title.trim(),url,content]);
  if(!x.rowCount)return res.sendStatus(404);
  res.json(x.rows[0]);
 }));
 r.delete('/knowledge/:id',permittedFor('ai.knowledge_manage'),safe(async(req,res)=>{
  if(!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(req.params.id))return res.sendStatus(400);
  const x=await query('DELETE FROM crm_knowledge WHERE id=$1 AND company_id=$2 RETURNING id',[req.params.id,req.user.company_id]);
  if(!x.rowCount)return res.sendStatus(404);
  res.json({deleted:true,id:x.rows[0].id});
 }));
 r.get('/reviews',safe(async(req,res)=>{try{const x=await query('SELECT r.*,c.name contact_name FROM crm_review_requests r JOIN contacts c ON c.id=r.contact_id WHERE r.company_id=$1'+(req.user.role==='agent'?' AND (c.owner_id=$2 OR EXISTS(SELECT 1 FROM conversations cv WHERE cv.contact_id=c.id AND cv.company_id=c.company_id AND cv.assignee_id=$2))':'')+' ORDER BY r.created_at DESC',[req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])]);res.json(x.rows)}catch(e){if(e?.code==='42P01')return res.json([]);throw e}}));
 r.post('/reviews',safe(async(req,res)=>{const {contact_id,platform='google',review_url=null}=req.body;if(!['google','facebook','other'].includes(platform)||review_url&&(!/^https:\/\//.test(review_url)||review_url.length>2000))return res.status(400).json({error:'Invalid review request'});const c=await query('SELECT id FROM contacts WHERE id=$1 AND company_id=$2'+(req.user.role==='agent'?' AND (owner_id=$3 OR EXISTS(SELECT 1 FROM conversations cv WHERE cv.contact_id=contacts.id AND cv.company_id=contacts.company_id AND cv.assignee_id=$3))':''),[contact_id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])]);if(!c.rowCount)return res.status(404).json({error:'Contact not found'});const x=await query('INSERT INTO crm_review_requests(company_id,contact_id,platform,review_url) VALUES($1,$2,$3,$4) RETURNING *',[req.user.company_id,contact_id,platform,review_url]);res.status(201).json(x.rows[0])}));
 r.delete('/reviews/:id',safe(async(req,res)=>{const x=await query('DELETE FROM crm_review_requests WHERE id=$1 AND company_id=$2'+(req.user.role==='agent'?' AND EXISTS(SELECT 1 FROM contacts c WHERE c.id=crm_review_requests.contact_id AND c.company_id=crm_review_requests.company_id AND (c.owner_id=$3 OR EXISTS(SELECT 1 FROM conversations cv WHERE cv.contact_id=c.id AND cv.company_id=c.company_id AND cv.assignee_id=$3)))':'')+' RETURNING id',[req.params.id,req.user.company_id,...(req.user.role==='agent'?[req.user.id]:[])]);if(!x.rowCount)return res.sendStatus(404);res.json({ok:true})}));
 app.use('/api',r);
}