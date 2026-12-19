import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTelegramNotifier,formatAccessMessage,requestMeta} from '../server/telegram-settings.js';

const src=f=>readFileSync(new URL('../'+f,import.meta.url),'utf8');
function harness({env={},pref=null,company='Barão Free Shop'}={}){
 const sent=[];let t=1_700_000_000_000;
 const queryFn=async(sql)=>{
  if(sql.includes('crm_telegram_settings'))return {rows:pref?[pref]:[]};
  if(sql.includes('FROM public.companies'))return {rows:company?[{name:company}]:[]};
  if(sql.includes('crm_platform_admins'))return {rows:[]};
  return {rows:[]};
 };
 const fetchFn=async(url,opts)=>{sent.push({url,body:JSON.parse(opts.body)});return {ok:true,status:200}};
 const notifier=createTelegramNotifier({queryFn,fetchFn,env,now:()=>t,logger:{warn(){}}});
 return {sent,notifier,advance:ms=>{t+=ms}};
}
const user={id:'u1',name:'Ana',email:'ana@barao.example',role:'agent',company_id:'c1',password_hash:'SECRET_HASH'};
const meta={ip:'203.0.113.9',userAgent:'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36'};

test('login ok notifica una vez a plataforma y empresa, sin secretos',async()=>{
 const {sent,notifier}=harness({env:{TELEGRAM_BOT_TOKEN:'bot-secret',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'},
  pref:{enabled:true,events:['security_access'],chat_id:'-1002222222222'}});
 const r=await notifier.notifyAccess({success:true,user,meta});
 assert.equal(r.delivered,2);
 assert.deepEqual(sent.map(x=>x.body.chat_id).sort(),['-1001111111111','-1002222222222']);
 const text=sent[0].body.text;
 for(const part of ['Acceso exitoso','Ana','ana@barao.example','Barão Free Shop','agent','203.0.113.9','Chrome · Windows','Éxito'])assert.match(text,new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
 assert.doesNotMatch(text,/SECRET_HASH|bot-secret|password/i);
});

test('login nuevo siempre avisa: anti-spam no suprime accesos reales',async()=>{
 const {sent,notifier}=harness({env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'}});
 await notifier.notifyAccess({success:true,user,meta});
 const again=await notifier.notifyAccess({success:true,user,meta});
 assert.equal(again.delivered,1);assert.equal(sent.length,2);
});

test('todo usuario/empresa/rol avisa al destino global sin activar nada por empresa',async()=>{
 const {sent,notifier}=harness({env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'},pref:null});
 const people=[
  {id:'a1',name:'Agente Barão',email:'a@barao.example',role:'agent',company_id:'c-barao'},
  {id:'o1',name:'Owner Zarko',email:'o@zarko.example',role:'owner',company_id:'c-zarko'},
  {id:'m1',name:'Manager',email:'m@zarko.example',role:'manager',company_id:'c-zarko'},
 ];
 for(const u of people)assert.equal((await notifier.notifyAccess({success:true,user:u,meta})).delivered,1);
 assert.equal((await notifier.notifyAccess({success:true,user:{id:'g1',name:'Admin',email:'g@example.com',role:'admin global',company_id:'c-barao'},companyId:'c-barao',companyName:'Barão Free Shop',meta,kind:'support'})).delivered,1);
 assert.equal((await notifier.notifyAccess({success:false,user:people[0],attemptedEmail:people[0].email,meta})).delivered,1);
 assert.equal(sent.length,5);
 assert.ok(sent.every(x=>x.body.chat_id==='-1001111111111'));
 assert.match(sent[3].body.text,/modo soporte/);
});

test('error de preferencias de empresa no bloquea el destino global',async()=>{
 const sent=[];
 const notifier=createTelegramNotifier({queryFn:async sql=>{if(sql.includes('crm_telegram_settings'))throw Object.assign(new Error('boom'),{code:'XX000'});return {rows:[{name:'Barão Free Shop'}]}},fetchFn:async(url,opts)=>{sent.push(JSON.parse(opts.body));return {ok:true,status:200}},env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'},logger:{warn(){}}});
 assert.equal((await notifier.notifyAccess({success:true,user,meta})).delivered,1);
 assert.equal(sent.length,1);
});

test('sin variables informa exactamente cuál falta',async()=>{
 const a=harness({env:{}});
 assert.equal((await a.notifier.notifyAccess({success:true,user,meta})).missing,'TELEGRAM_BOT_TOKEN + TELEGRAM_PLATFORM_CHAT_ID');
 const b=harness({env:{TELEGRAM_BOT_TOKEN:'x'}});
 assert.equal((await b.notifier.notifyAccess({success:true,user,meta})).missing,'TELEGRAM_PLATFORM_CHAT_ID');
});

test('fallo con usuario y fallo desconocido notifican solo destinos válidos, anti-spam',async()=>{
 const {sent,notifier}=harness({env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'},
  pref:{enabled:true,events:['security_access'],chat_id:'-1002222222222'}});
 await notifier.notifyAccess({success:false,user,attemptedEmail:user.email,meta});
 assert.equal(sent.length,2);assert.match(sent[0].body.text,/fallido/);
 const dup=await notifier.notifyAccess({success:false,user,attemptedEmail:user.email,meta});
 assert.equal(dup.suppressed,true);assert.equal(sent.length,2);
 await notifier.notifyAccess({success:false,attemptedEmail:'nadie@example.com',meta});
 assert.equal(sent.length,3); // solo plataforma, sin empresa
 assert.match(sent[2].body.text,/Desconocido/);
});

test('sin configuración no rompe ni envía; empresa sin activar no recibe',async()=>{
 const a=harness({env:{}});
 assert.deepEqual(await a.notifier.notifyAccess({success:true,user,meta}),{delivered:0,configured:false,missing:'TELEGRAM_BOT_TOKEN + TELEGRAM_PLATFORM_CHAT_ID'});
 assert.equal(a.sent.length,0);
 const b=harness({env:{TELEGRAM_BOT_TOKEN:'x'},pref:{enabled:false,events:['security_access'],chat_id:'-1002222222222'}});
 assert.equal((await b.notifier.notifyAccess({success:true,user,meta})).configured,false);
 assert.equal(b.sent.length,0);
});

test('mismo chat plataforma/empresa no duplica; eventos genéricos no usan destino global',async()=>{
 const {sent,notifier}=harness({env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_CHAT_ID:'-1001111111111'},
  pref:{enabled:true,events:['security_access','new_contact'],chat_id:'-1001111111111'}});
 assert.equal((await notifier.notifyAccess({success:true,user,meta})).delivered,1);
 const c=harness({env:{TELEGRAM_BOT_TOKEN:'x',TELEGRAM_PLATFORM_CHAT_ID:'-1001111111111'},pref:null});
 assert.equal((await c.notifier.notifyTelegram('c1','new_contact','Contacto: X')).delivered,0);
 assert.equal(c.sent.length,0);
});

test('mensaje y meta: IP de proxy, dispositivo, sin campos sensibles',()=>{
 const m=requestMeta({headers:{'x-forwarded-for':'198.51.100.4, 10.0.0.1','user-agent':meta.userAgent},socket:{remoteAddress:'::ffff:127.0.0.1'}});
 assert.equal(m.ip,'198.51.100.4');
 const text=formatAccessMessage({success:true,user:{...user,token:'SECRET'},companyName:'Zarko',meta:m,at:new Date(0)});
 assert.doesNotMatch(text,/SECRET/);
});

test('login, fallo y soporte están conectados; sin chat hardcodeado',()=>{
 const index=src('server/index.js'),panel=src('src/main.jsx'),tg=src('server/telegram-settings.js');
 assert.match(index,/await notifyAccess\(\{success:false/);
 assert.match(index,/await notifyAccess\(\{success:true,user:u/);
 assert.match(index,/kind:'support'/);
 assert.doesNotMatch(index,/notifyTelegram\(u\.company_id,'security_access','Inicio/);
 assert.doesNotMatch(panel+tg,/-5468425894/);
 assert.match(panel,/tab==='telegram'&&user\.role==='owner'&&<TelegramOwnerPanel\/>/);
 assert.match(panel,/TELEGRAM_PLATFORM_CHAT_ID/);
 assert.match(panel,/access_notifications/);
 assert.doesNotMatch(index,/void notifyAccess/);
 assert.match(tg,/TELEGRAM_PLATFORM_CHAT_ID/);
});
