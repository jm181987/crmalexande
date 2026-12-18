import React,{useEffect,useRef,useState} from 'react';

export default function KnjproPanel({lang='es'}){
 const t=({
 es:['Proveedor adicional · KNJ BOT CLOUD','Proveedor administrativo opcional. No envía ni recibe mensajes: la API no documenta mensajería, webhooks ni campañas. Evolution y BuilderBot siguen activos.','Consultar estado','Mostrar QR','Consultar ajustes','No disponible o sin configurar.','Estado','IA habilitada','Sí','No','El QR es temporal. Consultalo nuevamente si caduca.'],
 pt:['Provedor adicional · KNJ BOT CLOUD','Provedor administrativo opcional. Não envia nem recebe mensagens: a API não documenta mensageria, webhooks nem campanhas. Evolution e BuilderBot seguem ativos.','Consultar status','Mostrar QR','Consultar ajustes','Indisponível ou não configurado.','Status','IA habilitada','Sim','Não','O QR é temporário. Consulte novamente se expirar.'],
 en:['Additional provider · KNJ BOT CLOUD','Optional administrative provider. It does not send or receive messages: the API documents no messaging, webhooks or campaigns. Evolution and BuilderBot stay active.','Check status','Show QR','Check settings','Unavailable or not configured.','Status','AI enabled','Yes','No','The QR is temporary. Request it again if it expires.']
 })[lang]||[];
 const [config,setConfig]=useState(null),[form,setForm]=useState({knj_company_id:'',bot_id:'',instance_id:'',api_token:'',enabled:false});
 const [status,setStatus]=useState(null),[settings,setSettings]=useState(null),[qr,setQr]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 const active=useRef(null),url=useRef('');
 useEffect(()=>()=>{active.current?.abort();if(url.current)URL.revokeObjectURL(url.current)},[]);
 useEffect(()=>{fetch('/api/knjpro/config',{credentials:'same-origin',cache:'no-store'}).then(r=>r.ok?r.json():null).then(c=>{if(c){setConfig(c);setForm(f=>({...f,knj_company_id:c.knj_company_id||'',bot_id:c.bot_id||'',instance_id:c.instance_id||'',enabled:!!c.enabled}))}}).catch(()=>{})},[]);
 async function saveConfig(){if(!window.confirm('¿Guardar la configuración KNJ de esta empresa?'))return;setBusy(true);try{const r=await fetch('/api/knjpro/config',{method:'PUT',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({...form,confirm:true})});if(!r.ok)throw Error('save');setForm(f=>({...f,api_token:''}));setNotice('Configuración KNJ guardada.')}catch{setNotice(t[5])}finally{setBusy(false)}}
 async function runAction(action){if(!window.confirm('¿Confirmás la acción '+action+' en la instancia KNJ?'))return;setBusy(true);try{const r=await fetch('/api/knjpro/actions',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,confirm:true})});if(!r.ok)throw Error('action');setNotice('Acción '+action+' enviada.')}catch{setNotice(t[5])}finally{setBusy(false)}}
 async function load(kind){
  if(active.current)return;
  const controller=new AbortController();active.current=controller;setBusy(true);setNotice('');
  if(url.current){URL.revokeObjectURL(url.current);url.current='';setQr('')}
  try{
   const r=await fetch('/api/knjpro/'+kind,{credentials:'same-origin',cache:'no-store',signal:controller.signal});
   if(!r.ok)throw Error('Unavailable');
   if(kind==='qr'){
    if(!r.headers.get('content-type')?.startsWith('image/png'))throw Error('Invalid QR');
    const blob=await r.blob();if(controller.signal.aborted)return;
    url.current=URL.createObjectURL(blob);setQr(url.current);
   }else{
    const result=await r.json();if(controller.signal.aborted)return;
    if(kind==='status')setStatus(result.data);else setSettings(result.data);
   }
  }catch(e){if(!controller.signal.aborted){setNotice(t[5]);setStatus(null);setSettings(null)}}
  finally{if(!controller.signal.aborted){active.current=null;setBusy(false)}}
 }
 return <div className="panel" style={{padding:20,marginBottom:18,display:'grid',gap:12}}>
 <h3>{t[0]}</h3><p>{t[1]}</p>
 <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
 <button type="button" disabled={busy} onClick={()=>load('status')}>{t[2]}</button>
 <button type="button" disabled={busy||!status?.qr_available} onClick={()=>load('qr')}>{t[3]}</button>
 <button type="button" disabled={busy} onClick={()=>load('settings')}>{t[4]}</button>
 </div>
 {notice&&<p role="status">{notice}</p>}
 {status&&<p>{t[6]}: {status.status}</p>}
 {settings&&<p>{t[7]}: {settings.ai_enabled===true?t[8]:t[9]}</p>}
 {config&&<div style={{display:'grid',gap:8,maxWidth:520}}>
 <p>{config.enabled?'KNJ habilitado para esta empresa':'KNJ desactivado para esta empresa'} · {config.configured?'Token guardado':'Sin token'}</p>
 <label>ID empresa KNJ<input value={form.knj_company_id} onChange={e=>setForm({...form,knj_company_id:e.target.value})} inputMode="numeric"/></label>
 <label>ID bot<input value={form.bot_id} onChange={e=>setForm({...form,bot_id:e.target.value})} inputMode="numeric"/></label>
 <label>ID instancia<input value={form.instance_id} onChange={e=>setForm({...form,instance_id:e.target.value})} inputMode="numeric"/></label>
 <label>Token (solo para guardar/reemplazar)<input type="password" autoComplete="new-password" value={form.api_token} onChange={e=>setForm({...form,api_token:e.target.value})}/></label>
 <label><input type="checkbox" checked={form.enabled} onChange={e=>setForm({...form,enabled:e.target.checked})}/> Habilitar KNJ para esta empresa</label>
 <button type="button" disabled={busy} onClick={saveConfig}>Guardar configuración KNJ</button>
 <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
 {['start','stop','restart','relink'].map(a=><button key={a} type="button" disabled={busy||!config.enabled} onClick={()=>runAction(a)}>{a}</button>)}
 </div></div>}
 {qr&&<div><img src={qr} alt="WhatsApp QR" style={{maxWidth:240,width:'100%'}}/><p>{t[10]}</p></div>}
 </div>;
}
