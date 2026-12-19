// Lazy DB import keeps this module unit-testable without pg installed.
const defaultQuery=async(...args)=>(await import('./db.js')).query(...args);
import {createHash} from 'node:crypto';

export const TELEGRAM_EVENTS=['new_opportunity','security_access','new_contact'];
const DEFAULT_EVENTS=['new_opportunity','security_access','new_contact'];
const validChatId=id=>/^-?\d{5,20}$/.test(String(id||''))&&String(id)!=='0';
const safe=(value,max=160)=>String(value??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const isMissingTable=e=>e?.code==='42P01'||e?.code==='42703';

// Device summary from User-Agent: browser + OS only, never the raw string
// beyond a short sanitized slice. No passwords/tokens ever enter a message:
// every field below is whitelisted.
export function deviceSummary(userAgent){
 const ua=safe(userAgent,300);
 if(!ua)return 'No informado';
 const os=/Windows/i.test(ua)?'Windows':/Android/i.test(ua)?'Android':/iPhone|iPad|iOS/i.test(ua)?'iOS':/Mac OS|Macintosh/i.test(ua)?'macOS':/Linux/i.test(ua)?'Linux':'Otro sistema';
 const browser=/Edg\//i.test(ua)?'Edge':/OPR\/|Opera/i.test(ua)?'Opera':/Chrome\//i.test(ua)?'Chrome':/Firefox\//i.test(ua)?'Firefox':/Safari\//i.test(ua)?'Safari':'Otro navegador';
 return browser+' · '+os;
}
export function requestMeta(req){
 const forwarded=String(req?.headers?.['x-forwarded-for']||'').split(',')[0].trim();
 const ip=safe(forwarded||req?.socket?.remoteAddress||req?.ip||'',64).replace(/^::ffff:/,'')||'No informada';
 return {ip,userAgent:safe(req?.headers?.['user-agent']||'',300)};
}
export function formatAccessMessage({success,user,attemptedEmail,companyName,meta,at,kind}){
 const when=at instanceof Date?at:new Date(at||Date.now());
 let local;try{local=new Intl.DateTimeFormat('es-UY',{timeZone:'America/Montevideo',dateStyle:'short',timeStyle:'medium'}).format(when)}catch{local=when.toISOString()}
 const lines=[
  (success?'🔐':'⚠️')+' ZARKO CRM | '+(kind==='support'?'Acceso en modo soporte':success?'Acceso exitoso':'Intento de acceso fallido'),
  'Usuario: '+safe(user?.name||'Desconocido',120),
  'Email: '+safe(user?.email||attemptedEmail||'No informado',160),
  'Empresa: '+safe(companyName||'No informada',160),
  'Rol: '+safe(user?.role||'No informado',40),
  'Fecha/hora: '+local+' (America/Montevideo)',
  'IP: '+safe(meta?.ip||'No informada',64),
  'Dispositivo: '+deviceSummary(meta?.userAgent),
  'Resultado: '+(success?'Éxito':'Fallo'),
 ];
 return lines.join('\n');
}

export function createTelegramNotifier({queryFn=defaultQuery,fetchFn=globalThis.fetch,env=process.env,now=()=>Date.now(),logger=console}={}){
 const cleanEnv=v=>String(v||'').trim().replace(/^["']|["']$/g,'').trim();
 const token=()=>cleanEnv(env.TELEGRAM_BOT_TOKEN);
 // Platform destination receives EVERY access (all users/companies).
 // TELEGRAM_CHAT_ID is the legacy name for that same platform destination;
 // it is never used as a company fallback, so one company's contacts or
 // opportunities cannot leak into another company's chat.
 const platformChatId=()=>cleanEnv(env.TELEGRAM_PLATFORM_CHAT_ID||env.TELEGRAM_CHAT_ID);
 const recent=new Map(); // dedupe/anti-spam, per process
 const prune=t=>{for(const [k,v] of recent)if(t-v>10*60_000)recent.delete(k)};
 async function preferences(companyId){
  try{
   const r=await queryFn('SELECT enabled,events,chat_id FROM public.crm_telegram_settings WHERE company_id=$1',[companyId]);
   return r.rows[0]||{enabled:false,events:DEFAULT_EVENTS,chat_id:null};
  }catch(e){if(isMissingTable(e))return {enabled:false,events:DEFAULT_EVENTS,chat_id:null,migration_required:true};throw e}
 }
 async function companyName(companyId){
  if(!companyId)return null;
  try{const r=await queryFn('SELECT name FROM public.companies WHERE id=$1',[companyId]);return r.rows[0]?.name||null}
  catch{return null}
 }
 async function deliver(message,chatId){
  if(!token()||!validChatId(chatId))return {ok:false,error:'Telegram no configurado (falta TELEGRAM_BOT_TOKEN o chat de destino)'};
  let response;
  try{response=await fetchFn('https://api.telegram.org/bot'+token()+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chatId,text:message,disable_web_page_preview:true}),signal:AbortSignal.timeout(4000)})}
  catch{return {ok:false,error:'Telegram connection failed'}}
  if(!response.ok)return {ok:false,error:'Telegram rejected the message',provider_status:response.status};
  return {ok:true};
 }
 // Generic company events (contacts/opportunities/security changes):
 // only the company's own configured chat.
 async function notifyTelegram(companyId,event,details){
  if(!TELEGRAM_EVENTS.includes(event)||!companyId)return {delivered:0};
  try{
   const pref=await preferences(companyId);
   if(!pref.enabled||!pref.events.includes(event)||!validChatId(pref.chat_id))return {delivered:0,configured:false};
   const title={new_opportunity:'Nueva oportunidad comercial',security_access:'Alerta de seguridad y accesos',new_contact:'Nuevo contacto registrado'}[event];
   const message='🔔 ZARKO CRM | '+title+'\n'+safe(details,700)+'\n'+new Date(now()).toISOString();
   const result=await deliver(message,pref.chat_id);
   if(!result.ok)logger.warn('Telegram notification not delivered:',result.error,result.provider_status||'');
   return {delivered:result.ok?1:0,configured:true};
  }catch(e){logger.warn('Telegram notification error:',e.code||e.message);return {delivered:0}}
 }
 // Every real access: platform destination always (if configured) plus the
 // company's own chat when the company enabled security_access. A session
 // refresh never reaches the login route, so it cannot duplicate; repeated
 // logins from the same user/IP/device inside the window are suppressed,
 // and failed attempts are rate-limited harder against spam.
 async function notifyAccess({success,user=null,attemptedEmail=null,companyId=null,companyName:name=null,meta={},kind='login'}={}){
  try{
   const t=now();prune(t);
   const identity=String(user?.id||attemptedEmail||'unknown').toLowerCase();
   const fingerprint=createHash('sha256').update([kind,success?'ok':'fail',identity,meta.ip||'',meta.userAgent||''].join('|')).digest('hex').slice(0,24);
   // A successful login is a real access and ALWAYS notifies: a session
   // refresh never reaches the login route, so it cannot duplicate, and
   // anti-spam must never suppress a real access. Only identical failed
   // attempts inside a short window are collapsed against brute-force spam.
   if(!success&&recent.has(fingerprint)&&t-recent.get(fingerprint)<60_000)return {delivered:0,suppressed:true};
   const destinations=new Set();
   // Platform destination first and unconditional: every user, company and
   // role, with no per-company opt-in. Company chat is only an extra copy.
   if(validChatId(platformChatId()))destinations.add(platformChatId());
   const cid=companyId||user?.company_id||null;
   if(cid){
    try{
     const pref=await preferences(cid);
     if(pref.enabled&&pref.events.includes('security_access')&&validChatId(pref.chat_id))destinations.add(String(pref.chat_id));
    }catch(e){logger.warn('Telegram company preferences unavailable, platform destination still notified:',e.code||e.message)}
   }
   if(!token()||destinations.size===0){
    const missing=[!token()?'TELEGRAM_BOT_TOKEN':null,destinations.size===0?'TELEGRAM_PLATFORM_CHAT_ID':null].filter(Boolean).join(' + ');
    logger.warn('Telegram access notification NOT sent: missing '+missing+' in Coolify environment (redeploy after setting)');
    return {delivered:0,configured:false,missing};
   }
   const message=formatAccessMessage({success,user,attemptedEmail,companyName:name||await companyName(cid),meta,at:new Date(t),kind});
   let delivered=0;
   for(const chatId of destinations){
    const result=await deliver(message,chatId);
    if(result.ok)delivered++;else logger.warn('Telegram access notification not delivered:',result.error,result.provider_status||'');
   }
   if(!success&&delivered>0)recent.set(fingerprint,t);
   return {delivered,configured:true};
  }catch(e){logger.warn('Telegram access notification error:',e.code||e.message);return {delivered:0}}
 }
 async function isPlatformAdmin(userId){
  try{const r=await queryFn('SELECT 1 FROM public.crm_platform_admins a JOIN public.users u ON u.id=a.user_id WHERE a.user_id=$1 AND u.is_active=true',[userId]);return !!r.rowCount}
  catch(e){if(isMissingTable(e))return false;throw e}
 }
 function registerTelegramSettings(app,auth){
  // Owner of the company, or verified global admin (incl. support mode).
  const guard=async(req,res,next)=>{
   try{
    if(req.user.role==='owner'&&!req.user.support_mode)return next();
    if(req.actionPermissions?.['settings.credentials']===true)return next();
    if(await isPlatformAdmin(req.user.id)){req.telegramGlobalAdmin=true;return next()}
    return res.sendStatus(403);
   }catch(e){return next(e)}
  };
  const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
  app.get('/api/settings/telegram',auth,guard,wrap(async(req,res)=>{
   const pref=await preferences(req.user.company_id);
   const globalAdmin=!!req.telegramGlobalAdmin||await isPlatformAdmin(req.user.id);
   const companyConfigured=!!(pref.enabled&&pref.events.includes('security_access')&&validChatId(pref.chat_id));
   const platformConfigured=validChatId(platformChatId());
   res.json({enabled:pref.enabled,events:pref.events,bot_configured:!!token(),
    chat_configured:validChatId(pref.chat_id),chat_id:pref.chat_id||'',
    platform_chat_configured:platformConfigured,
    ...(globalAdmin?{platform_chat_id:platformChatId()}:{}),
    access_notifications:{active:!!token()&&platformConfigured,platform_configured:platformConfigured,company_configured:companyConfigured,missing:[!token()?'TELEGRAM_BOT_TOKEN':null,!platformConfigured?'TELEGRAM_PLATFORM_CHAT_ID':null].filter(Boolean),setup:'Cargá TELEGRAM_BOT_TOKEN y TELEGRAM_PLATFORM_CHAT_ID en Coolify (Environment Variables) y redeploy: todo acceso de cualquier usuario avisa a ese destino global, sin activar nada por empresa.'},
    migration_required:!!pref.migration_required});
  }));
  app.put('/api/settings/telegram',auth,guard,wrap(async(req,res)=>{
   const {enabled,events,chat_id}=req.body||{};
   const chatId=typeof chat_id==='string'?chat_id.trim():'';
   if(typeof enabled!=='boolean'||!Array.isArray(events)||events.some(e=>!TELEGRAM_EVENTS.includes(e))||new Set(events).size!==events.length||(chatId!==''&&!validChatId(chatId)))return res.status(400).json({error:'Invalid Telegram preferences'});
   try{
    await queryFn('INSERT INTO public.crm_telegram_settings(company_id,enabled,events,chat_id) VALUES($1,$2,$3,$4) ON CONFLICT(company_id) DO UPDATE SET enabled=EXCLUDED.enabled,events=EXCLUDED.events,chat_id=EXCLUDED.chat_id,updated_at=now()',[req.user.company_id,enabled,events,chatId||null]);
   }catch(e){if(isMissingTable(e))return res.status(503).json({error:'Run database migration before saving Telegram settings'});throw e}
   res.json({ok:true});
  }));
  app.post('/api/settings/telegram/test',auth,guard,wrap(async(req,res)=>{
   if(!token())return res.status(503).json({error:'TELEGRAM_BOT_TOKEN is not configured in Coolify'});
   const pref=await preferences(req.user.company_id);
   const globalAdmin=!!req.telegramGlobalAdmin||await isPlatformAdmin(req.user.id);
   const destination=validChatId(pref.chat_id)?pref.chat_id:(globalAdmin&&validChatId(platformChatId())?platformChatId():'');
   if(!destination)return res.status(503).json({error:'Sin chat de destino: cargá el ID del grupo de la empresa o configurá TELEGRAM_PLATFORM_CHAT_ID'});
   const result=await deliver('✅ ZARKO CRM | Prueba de Telegram\nEnviada por '+safe(req.user.name,120)+' ('+safe(req.user.role,40)+').\n'+new Date(now()).toISOString(),destination);
   if(!result.ok)return res.status(502).json({error:result.error,provider_status:result.provider_status});
   res.json({ok:true,message:'Telegram aceptó el mensaje de prueba. Revisá el chat de destino.'});
  }));
 }
 return {notifyTelegram,notifyAccess,registerTelegramSettings,preferences,platformChatId};
}

const defaultNotifier=createTelegramNotifier();
export const notifyTelegram=defaultNotifier.notifyTelegram;
export const notifyAccess=defaultNotifier.notifyAccess;
export const registerTelegramSettings=defaultNotifier.registerTelegramSettings;
