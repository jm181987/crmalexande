import React,{useEffect,useRef,useState} from 'react';

export default function KnjproPanel({lang='es'}){
 const t=({
 es:['Proveedor adicional · KNJ BOT CLOUD','Piloto administrativo. No cambia el proveedor de mensajes activo.','Consultar estado','Mostrar QR','Consultar ajustes','No disponible o sin configurar.','Estado','IA habilitada','Sí','No','El QR es temporal. Consultalo nuevamente si caduca.'],
 pt:['Provedor adicional · KNJ BOT CLOUD','Piloto administrativo. Não altera o provedor de mensagens ativo.','Consultar status','Mostrar QR','Consultar ajustes','Indisponível ou não configurado.','Status','IA habilitada','Sim','Não','O QR é temporário. Consulte novamente se expirar.'],
 en:['Additional provider · KNJ BOT CLOUD','Administrative pilot. Does not change the active messaging provider.','Check status','Show QR','Check settings','Unavailable or not configured.','Status','AI enabled','Yes','No','The QR is temporary. Request it again if it expires.']
 })[lang]||[];
 const [status,setStatus]=useState(null),[settings,setSettings]=useState(null),[qr,setQr]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 const active=useRef(null),url=useRef('');
 useEffect(()=>()=>{active.current?.abort();if(url.current)URL.revokeObjectURL(url.current)},[]);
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
 {qr&&<div><img src={qr} alt="WhatsApp QR" style={{maxWidth:240,width:'100%'}}/><p>{t[10]}</p></div>}
 </div>;
}
