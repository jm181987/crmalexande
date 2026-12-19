import {query} from './db.js';
import {appointmentRemindersEngineStatus} from './engine-status.js';
export {appointmentRemindersEngineStatus};
import {selectedWhatsappProvider,sendKnjproText,knjproCompanyConfig} from './knjpro-messaging.js';
import {createKnjproClient,knjproInstanceState,normalizeKnjproPhone} from './knjpro.js';

const supportedLanguages=new Set(['es','pt','en']);
export function appointmentLanguage(value,fallback='es'){
 const raw=String(value||'').trim().toLowerCase().replace('_','-');
 const lang=raw.split('-')[0];
 return supportedLanguages.has(lang)?lang:fallback;
}
export function appointmentReminderMessage({name,title,startAt,offset,language='es',timeZone='America/Montevideo',internal=false}){
 const lang=appointmentLanguage(language);
 const locale={es:'es-UY',pt:'pt-BR',en:'en-US'}[lang];
 const when=new Intl.DateTimeFormat(locale,{timeZone,dateStyle:'short',timeStyle:'short'}).format(new Date(startAt));
 const lead=offset===180?{es:'3 horas',pt:'3 horas',en:'3 hours'}:offset===60?{es:'1 hora',pt:'1 hora',en:'1 hour'}:{es:'10 minutos',pt:'10 minutos',en:'10 minutes'};
 if(internal)return {es:`Recordatorio de cita: ${title}. Fecha y hora: ${when}. Faltan ${lead[lang]}.`,pt:`Lembrete de agendamento: ${title}. Data e hora: ${when}. Faltam ${lead[lang]}.`,en:`Appointment reminder: ${title}. Date and time: ${when}. Approximately ${lead[lang]} remaining.`}[lang];
 return {es:`Hola ${name}, te recordamos tu cita: ${title}. Fecha y hora: ${when}. Faltan aproximadamente ${lead[lang]}.`,pt:`Olá ${name}, lembramos do seu agendamento: ${title}. Data e hora: ${when}. Faltam aproximadamente ${lead[lang]}.`,en:`Hello ${name}, this is a reminder of your appointment: ${title}. Date and time: ${when}. Approximately ${lead[lang]} remaining.`}[lang];
}

const offsets=[180,60,10];
// Un recordatorio en 'sending' cuyo due_at pasó hace más de 5 minutos está
// trabado: el envío tiene timeout de 12-15 s y el despacho corre cada 60 s,
// así que ningún envío vivo tarda eso. Vuelve a 'pending' si todavía está
// dentro de la ventana de 30 min (claim atómico: solo una réplica lo toma)
// o se marca 'skipped' si ya venció la ventana. Sin duplicar envíos.
export async function recoverStuckAppointmentReminders(queryFn=query){
 let recovered=0,skipped=0;
 for(const table of ['crm_appointment_reminders','crm_internal_appointment_reminders']){
  const back=await queryFn(`UPDATE public.${table} r SET status='pending',error_code='recovered_stuck_sending' FROM appointments a WHERE a.id=r.appointment_id AND a.company_id=r.company_id AND r.status='sending' AND r.due_at<=now()-interval '5 minutes' AND r.due_at>now()-interval '30 minutes' AND a.start_at>now() AND a.status='scheduled' RETURNING r.id`);
  recovered+=back.rowCount||0;
  const old=await queryFn(`UPDATE public.${table} r SET status='skipped',error_code='expired_or_cancelled' FROM appointments a WHERE a.id=r.appointment_id AND a.company_id=r.company_id AND r.status='sending' AND (r.due_at<=now()-interval '35 minutes' OR a.start_at<=now() OR a.status<>'scheduled') RETURNING r.id`);
  skipped+=old.rowCount||0;
 }
 return {recovered,skipped};
}

export async function queueAppointmentReminders(appointment,queryFn=query){
 if(!appointment?.contact_id)throw Error('contact_required_for_reminders');
 const contact=await queryFn("SELECT c.phone FROM contacts c WHERE c.id=$1 AND c.company_id=$2 AND NOT EXISTS (SELECT 1 FROM crm_contact_consents co WHERE co.company_id=c.company_id AND co.contact_id=c.id AND co.channel='whatsapp' AND co.opted_in=false)",[appointment.contact_id,appointment.company_id]);
 if(!contact.rowCount)throw Error('contact_unavailable_or_opted_out');
 if(!/^\+?\d{8,15}$/.test(contact.rows[0].phone||''))throw Error('valid_whatsapp_phone_required');
 for(const offset of offsets){
  const due=new Date(new Date(appointment.start_at).getTime()-offset*60000);
  if(due.getTime()<=Date.now())continue;
  await queryFn("INSERT INTO public.crm_appointment_reminders(company_id,appointment_id,offset_minutes,due_at) VALUES($1,$2,$3,$4) ON CONFLICT(appointment_id,offset_minutes) DO NOTHING",[appointment.company_id,appointment.id,offset,due.toISOString()]);
 }
}
export async function dispatchAppointmentReminders({limit=20,queryFn=query}={}){
 if(process.env.CRM_APPOINTMENT_REMINDERS_ENABLED!=='true')return {disabled:true};
 const recovery=await recoverStuckAppointmentReminders(queryFn).catch(()=>({recovered:0,skipped:0}));
 const url=(process.env.EVOLUTION_API_URL||'').replace(/\/$/,'');
 const rows=await queryFn("SELECT r.id,r.company_id,r.offset_minutes,a.title,a.start_at,a.status,c.name AS contact_name,c.phone,c.custom_fields AS contact_fields FROM public.crm_appointment_reminders r JOIN appointments a ON a.id=r.appointment_id AND a.company_id=r.company_id JOIN contacts c ON c.id=a.contact_id AND c.company_id=a.company_id WHERE NOT EXISTS (SELECT 1 FROM crm_contact_consents co WHERE co.company_id=c.company_id AND co.contact_id=c.id AND co.channel='whatsapp' AND co.opted_in=false) AND r.status='pending' AND r.due_at<=now() AND r.due_at>now()-interval '30 minutes' AND a.start_at>now() AND a.status='scheduled' ORDER BY r.due_at LIMIT $1",[Math.min(50,Math.max(1,limit))]);
 let sent=0,failed=0,skipped=0;
 for(const r of rows.rows){
  const provider=await selectedWhatsappProvider(r.company_id).catch(()=>'evolution');
  // Preserve the old behavior: without Evolution configured, Evolution
  // reminders stay pending instead of being marked failed.
  if(provider!=='knjpro'&&(!url||!process.env.EVOLUTION_API_KEY))continue;
  const claim=await queryFn("UPDATE public.crm_appointment_reminders SET status='sending' WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM appointments a WHERE NOT EXISTS (SELECT 1 FROM crm_contact_consents co WHERE co.company_id=a.company_id AND co.contact_id=a.contact_id AND co.channel='whatsapp' AND co.opted_in=false) AND a.id=public.crm_appointment_reminders.appointment_id AND a.company_id=public.crm_appointment_reminders.company_id AND a.status='scheduled' AND a.start_at>now()) RETURNING id",[r.id]);
  if(!claim.rowCount)continue;
  try{
   if(!/^\+?\d{8,15}$/.test(r.phone||''))throw Error('invalid_phone');
   const fields=r.contact_fields||{};
   const language=appointmentLanguage(fields.language||fields.idioma||fields.locale);
   const message=appointmentReminderMessage({name:r.contact_name,title:r.title,startAt:r.start_at,offset:r.offset_minutes,language,timeZone:process.env.CRM_APPOINTMENT_TIMEZONE||'America/Montevideo'});
   let external=null;
   if(provider==='knjpro'){
    external=await sendKnjproText(r.company_id,r.phone,message);
   }else{
    if(!url||!process.env.EVOLUTION_API_KEY)throw Error('evolution_not_configured');
    const inst=await queryFn("SELECT name FROM crm_evolution_instances WHERE company_id=$1 AND status IN ('open','connected') ORDER BY created_at DESC LIMIT 1",[r.company_id]);
    if(!inst.rowCount)throw Error('no_connected_evolution_instance');
    const response=await fetch(url+'/message/sendText/'+encodeURIComponent(inst.rows[0].name),{method:'POST',headers:{apikey:process.env.EVOLUTION_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({number:r.phone.replace(/^\+/,''),text:message}),signal:AbortSignal.timeout(12000)});
    if(!response.ok)throw Error('evolution_http_'+response.status);
    const data=await response.json().catch(()=>({}));
    external=data.key?.id||null;
   }
   await queryFn("UPDATE public.crm_appointment_reminders SET status='sent',sent_at=now(),external_id=$2,error_code=NULL WHERE id=$1",[r.id,external]);sent++;
  }catch(e){console.error('Client appointment reminder delivery failed',{reminder_id:r.id,company_id:r.company_id,reason:String(e.message).slice(0,120)});await queryFn("UPDATE public.crm_appointment_reminders SET status='failed',error_code=$2 WHERE id=$1",[r.id,String(e.message).slice(0,120)]);failed++}
 }
 const old=await queryFn("UPDATE public.crm_appointment_reminders r SET status='skipped',error_code='expired_or_cancelled' FROM appointments a WHERE a.id=r.appointment_id AND a.company_id=r.company_id AND r.status='pending' AND (r.due_at<=now()-interval '30 minutes' OR a.start_at<=now() OR a.status<>'scheduled') RETURNING r.id");
 skipped=old.rowCount;
 return {sent,failed,skipped:skipped+recovery.skipped,recovered:recovery.recovered};
}


const phoneDigits=value=>{const v=String(value||'').replace(/@s\.whatsapp\.net$/,'').replace(/^\+/,'');return /^\d{8,15}$/.test(v)?v:null};
async function commercialInstance(companyId,queryFn=query){
 const result=await queryFn("SELECT name FROM crm_evolution_instances WHERE company_id=$1 AND status IN ('open','connected') ORDER BY created_at DESC LIMIT 1",[companyId]);
 return result.rows[0]?.name||null;
}
async function commercialNumber(instance,url,key){
 const response=await fetch(url+'/instance/fetchInstances?instanceName='+encodeURIComponent(instance),{headers:{apikey:key},signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Error('evolution_instance_lookup_'+response.status);
 const raw=await response.json(),items=Array.isArray(raw)?raw:[raw];
 const match=items.find(x=>x?.name===instance||x?.instance?.instanceName===instance)||items[0];
 return phoneDigits(match?.ownerJid)||phoneDigits(match?.instance?.ownerJid)||phoneDigits(match?.number)||phoneDigits(match?.instance?.number)||phoneDigits(match?.instance?.owner);
}
export async function queueInternalAppointmentReminders(appointment,queryFn=query){
 for(const offset of offsets){
  const due=new Date(new Date(appointment.start_at).getTime()-offset*60000);
  if(due.getTime()<=Date.now())continue;
  await queryFn("INSERT INTO public.crm_internal_appointment_reminders(company_id,appointment_id,offset_minutes,due_at) VALUES($1,$2,$3,$4) ON CONFLICT(appointment_id,offset_minutes) DO NOTHING",[appointment.company_id,appointment.id,offset,due.toISOString()]);
 }
}
export async function dispatchInternalAppointmentReminders({limit=20,queryFn=query}={}){
 if(process.env.CRM_APPOINTMENT_REMINDERS_ENABLED!=='true')return {disabled:true};
 const recovery=await recoverStuckAppointmentReminders(queryFn).catch(()=>({recovered:0,skipped:0}));
 const url=(process.env.EVOLUTION_API_URL||'').replace(/\/$/,'');
 const key=process.env.EVOLUTION_API_KEY;
 const rows=await queryFn("SELECT r.id,r.company_id,r.offset_minutes,a.title,a.start_at FROM public.crm_internal_appointment_reminders r JOIN appointments a ON a.id=r.appointment_id AND a.company_id=r.company_id WHERE r.status='pending' AND r.due_at<=now() AND r.due_at>now()-interval '30 minutes' AND a.start_at>now() AND a.status='scheduled' ORDER BY r.due_at LIMIT $1",[Math.min(50,Math.max(1,limit))]);
 let sent=0,failed=0;
 const knjproNumberCache=new Map();
 // KNJ: the commercial number comes from the panel config, the environment,
 // or the instance status; the reminder is sent to that own number via KNJ.
 async function knjproCommercialNumber(companyId){
  if(knjproNumberCache.has(companyId))return knjproNumberCache.get(companyId);
  let number=null;
  const cfg=await knjproCompanyConfig(companyId).catch(()=>null);
  number=normalizeKnjproPhone(cfg?.commercial_phone);
  if(!number&&cfg?.token&&cfg?.instance_id){
   try{
    const remote=await createKnjproClient({token:cfg.token}).instance(cfg.instance_id);
    number=knjproInstanceState(remote).phone;
   }catch{/* fall through to the explicit error below */}
  }
  knjproNumberCache.set(companyId,number);
  return number;
 }
 const providers=[];
 for(const item of rows.rows)providers.push(await selectedWhatsappProvider(item.company_id).catch(()=>'evolution'));
 if((!url||!key)&&!providers.includes('knjpro'))return {disabled:true,reason:'evolution_not_configured',recovered:recovery.recovered,skipped:recovery.skipped};
 for(const [index,item] of rows.rows.entries()){
  const provider=providers[index];
  // Preserve the old behavior: without Evolution configured, Evolution
  // reminders stay pending instead of being marked failed.
  if(provider!=='knjpro'&&(!url||!key))continue;
  const claim=await queryFn("UPDATE public.crm_internal_appointment_reminders SET status='sending' WHERE id=$1 AND status='pending' RETURNING id",[item.id]);
  if(!claim.rowCount)continue;
  try{
   const message=appointmentReminderMessage({title:item.title,startAt:item.start_at,offset:item.offset_minutes,language:appointmentLanguage(process.env.CRM_APPOINTMENT_INTERNAL_LANGUAGE||'es'),timeZone:process.env.CRM_APPOINTMENT_TIMEZONE||'America/Montevideo',internal:true});
   let external=null;
   if(provider==='knjpro'){
    const number=await knjproCommercialNumber(item.company_id);
    if(!number)throw Error('knjpro_commercial_number_missing');
    external=await sendKnjproText(item.company_id,number,message);
   }else{
    const instance=await commercialInstance(item.company_id,queryFn);
    if(!instance)throw Error('no_connected_evolution_instance');
    const number=await commercialNumber(instance,url,key);
    if(!number)throw Error('commercial_whatsapp_number_unavailable');
    const response=await fetch(url+'/message/sendText/'+encodeURIComponent(instance),{method:'POST',headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify({number,text:message}),signal:AbortSignal.timeout(12000)});
    if(!response.ok)throw Error('evolution_http_'+response.status);
    const data=await response.json().catch(()=>({}));
    external=data.key?.id||null;
   }
   await queryFn("UPDATE public.crm_internal_appointment_reminders SET status='sent',sent_at=now(),external_id=$2,error_code=NULL WHERE id=$1",[item.id,external]);sent++;
  }catch(e){console.error('Commercial appointment reminder delivery failed',{reminder_id:item.id,company_id:item.company_id,reason:String(e.message).slice(0,120)});await queryFn("UPDATE public.crm_internal_appointment_reminders SET status='failed',error_code=$2 WHERE id=$1",[item.id,String(e.message).slice(0,120)]);failed++}
 }
 await queryFn("UPDATE public.crm_internal_appointment_reminders r SET status='skipped',error_code='expired_or_cancelled' FROM appointments a WHERE a.id=r.appointment_id AND a.company_id=r.company_id AND r.status='pending' AND (r.due_at<=now()-interval '30 minutes' OR a.start_at<=now() OR a.status<>'scheduled')");
 return {sent,failed,recovered:recovery.recovered,skipped:recovery.skipped};
}
