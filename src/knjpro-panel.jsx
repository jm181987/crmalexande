import React, {useEffect, useRef, useState} from 'react';

const STRINGS = {
  es: {
    title: 'Proveedor adicional · KNJ BOT CLOUD',
    intro: 'Proveedor opcional de WhatsApp. Con la configuración completa (habilitado + instancia + token) puede elegirse como proveedor principal para enviar desde Conversaciones, campañas y recordatorios; el webhook recibe mensajes y estados. Evolution y BuilderBot siguen disponibles.',
    status: 'Consultar estado', qr: 'Mostrar QR', settings: 'Consultar ajustes',
    unavailable: 'No disponible o sin configurar.', state: 'Estado', ai: 'IA habilitada',
    yes: 'Sí', no: 'No', qrHint: 'El QR es temporal. Consultalo nuevamente si caduca.',
    enabledOn: 'KNJ habilitado para esta empresa', enabledOff: 'KNJ desactivado para esta empresa',
    tokenSaved: 'Token guardado', tokenMissing: 'Sin token',
    companyId: 'ID empresa KNJ', botId: 'ID bot', instanceId: 'ID instancia',
    token: 'Token (solo para guardar/reemplazar)', enable: 'Habilitar KNJ para esta empresa',
    save: 'Guardar configuración KNJ', saved: 'Configuración KNJ guardada.',
    confirmSave: '¿Guardar la configuración KNJ de esta empresa?',
    messaging: 'Mensajería', messagingReady: 'Lista para enviar (configuración completa)',
    messagingOff: 'No lista: falta habilitar, instancia o token',
    webhookReady: 'Webhook listo para recibir', webhookOff: 'Webhook sin secreto guardado',
    webhookUrl: 'URL del webhook (la que KNJ debe llamar)',
    webhookSecret: 'Secreto del webhook (solo para guardar/reemplazar, mín. 16 caracteres)',
    registerWebhook: 'Registrar webhook en KNJ', deleteWebhook: 'Quitar webhook',
    checkWebhook: 'Consultar webhook en KNJ',
    webhookSaved: 'Webhook registrado en KNJ y secreto guardado.',
    webhookDeleted: 'Webhook eliminado.',
    confirmWebhook: '¿Registrar este webhook en la instancia KNJ?',
    confirmDeleteWebhook: '¿Eliminar el webhook de la instancia KNJ?',
    webhookRemote: 'Webhook en KNJ', webhookNone: 'sin webhook registrado'
  },
  pt: {
    title: 'Provedor adicional · KNJ BOT CLOUD',
    intro: 'Provedor opcional de WhatsApp. Com a configuração completa (habilitado + instância + token) pode ser escolhido como provedor principal para enviar de Conversas, campanhas e lembretes; o webhook recebe mensagens e status. Evolution e BuilderBot seguem disponíveis.',
    status: 'Consultar status', qr: 'Mostrar QR', settings: 'Consultar ajustes',
    unavailable: 'Indisponível ou não configurado.', state: 'Status', ai: 'IA habilitada',
    yes: 'Sim', no: 'Não', qrHint: 'O QR é temporário. Consulte novamente se expirar.',
    enabledOn: 'KNJ habilitado para esta empresa', enabledOff: 'KNJ desativado para esta empresa',
    tokenSaved: 'Token salvo', tokenMissing: 'Sem token',
    companyId: 'ID empresa KNJ', botId: 'ID bot', instanceId: 'ID instância',
    token: 'Token (só para salvar/substituir)', enable: 'Habilitar KNJ para esta empresa',
    save: 'Salvar configuração KNJ', saved: 'Configuração KNJ salva.',
    confirmSave: 'Salvar a configuração KNJ desta empresa?',
    messaging: 'Mensageria', messagingReady: 'Pronta para enviar (configuração completa)',
    messagingOff: 'Não pronta: falta habilitar, instância ou token',
    webhookReady: 'Webhook pronto para receber', webhookOff: 'Webhook sem segredo salvo',
    webhookUrl: 'URL do webhook (a que o KNJ deve chamar)',
    webhookSecret: 'Segredo do webhook (só para salvar/substituir, mín. 16 caracteres)',
    registerWebhook: 'Registrar webhook no KNJ', deleteWebhook: 'Remover webhook',
    checkWebhook: 'Consultar webhook no KNJ',
    webhookSaved: 'Webhook registrado no KNJ e segredo salvo.',
    webhookDeleted: 'Webhook removido.',
    confirmWebhook: 'Registrar este webhook na instância KNJ?',
    confirmDeleteWebhook: 'Remover o webhook da instância KNJ?',
    webhookRemote: 'Webhook no KNJ', webhookNone: 'sem webhook registrado'
  },
  en: {
    title: 'Additional provider · KNJ BOT CLOUD',
    intro: 'Optional WhatsApp provider. With a complete config (enabled + instance + token) it can be selected as the main provider for sending from Conversations, campaigns and reminders; the webhook receives messages and statuses. Evolution and BuilderBot remain available.',
    status: 'Check status', qr: 'Show QR', settings: 'Check settings',
    unavailable: 'Unavailable or not configured.', state: 'Status', ai: 'AI enabled',
    yes: 'Yes', no: 'No', qrHint: 'The QR is temporary. Request it again if it expires.',
    enabledOn: 'KNJ enabled for this company', enabledOff: 'KNJ disabled for this company',
    tokenSaved: 'Token saved', tokenMissing: 'No token',
    companyId: 'KNJ company ID', botId: 'Bot ID', instanceId: 'Instance ID',
    token: 'Token (only to save/replace)', enable: 'Enable KNJ for this company',
    save: 'Save KNJ config', saved: 'KNJ config saved.',
    confirmSave: 'Save the KNJ config for this company?',
    messaging: 'Messaging', messagingReady: 'Ready to send (complete config)',
    messagingOff: 'Not ready: enable it and set instance and token',
    webhookReady: 'Webhook ready to receive', webhookOff: 'Webhook secret not saved',
    webhookUrl: 'Webhook URL (the one KNJ must call)',
    webhookSecret: 'Webhook secret (only to save/replace, min. 16 characters)',
    registerWebhook: 'Register webhook in KNJ', deleteWebhook: 'Remove webhook',
    checkWebhook: 'Check webhook in KNJ',
    webhookSaved: 'Webhook registered in KNJ and secret saved.',
    webhookDeleted: 'Webhook removed.',
    confirmWebhook: 'Register this webhook on the KNJ instance?',
    confirmDeleteWebhook: 'Remove the webhook from the KNJ instance?',
    webhookRemote: 'Webhook in KNJ', webhookNone: 'no webhook registered'
  }
};

export default function KnjproPanel({lang = 'es'}) {
  const t = STRINGS[lang] || STRINGS.es;
  const [config, setConfig] = useState(null);
  const [form, setForm] = useState({knj_company_id: '', bot_id: '', instance_id: '', api_token: '', enabled: false});
  const [webhookForm, setWebhookForm] = useState({url: '', secret: ''});
  const [webhookRemote, setWebhookRemote] = useState(undefined);
  const [status, setStatus] = useState(null), [settings, setSettings] = useState(null);
  const [qr, setQr] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const active = useRef(null), url = useRef('');
  useEffect(() => () => { active.current?.abort(); if (url.current) URL.revokeObjectURL(url.current); }, []);

  async function refreshConfig() {
    const r = await fetch('/api/knjpro/config', {credentials: 'same-origin', cache: 'no-store'});
    if (!r.ok) return null;
    const c = await r.json();
    setConfig(c);
    setForm(f => ({...f, knj_company_id: c.knj_company_id || '', bot_id: c.bot_id || '', instance_id: c.instance_id || '', enabled: !!c.enabled}));
    setWebhookForm(f => ({...f, url: c.webhook_url || (window.location.origin + (c.webhook_endpoint || '/api/webhooks/knjpro'))}));
    return c;
  }
  useEffect(() => { refreshConfig().catch(() => {}); }, []);

  async function saveConfig() {
    if (!window.confirm(t.confirmSave)) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/config', {method: 'PUT', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...form, confirm: true})});
      if (!r.ok) throw Error('save');
      setForm(f => ({...f, api_token: ''}));
      setNotice(t.saved);
      await refreshConfig();
    } catch { setNotice(t.unavailable); } finally { setBusy(false); }
  }
  async function runAction(action) {
    if (!window.confirm('¿Confirmás la acción ' + action + ' en la instancia KNJ?')) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/actions', {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, confirm: true})});
      if (!r.ok) throw Error('action');
      setNotice('Acción ' + action + ' enviada.');
    } catch { setNotice(t.unavailable); } finally { setBusy(false); }
  }
  async function webhookCall(method, body) {
    const r = await fetch('/api/knjpro/webhook', {method, credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
    if (!r.ok) throw Error('webhook');
    return r.json();
  }
  async function registerWebhook() {
    if (!window.confirm(t.confirmWebhook)) return;
    setBusy(true);
    try {
      await webhookCall('PUT', {url: webhookForm.url, secret: webhookForm.secret, events: ['message.received', 'message.status'], enabled: true, confirm: true});
      setWebhookForm(f => ({...f, secret: ''}));
      setNotice(t.webhookSaved);
      await refreshConfig();
    } catch { setNotice(t.unavailable); } finally { setBusy(false); }
  }
  async function deleteWebhook() {
    if (!window.confirm(t.confirmDeleteWebhook)) return;
    setBusy(true);
    try {
      await webhookCall('DELETE', {confirm: true});
      setWebhookRemote(null);
      setNotice(t.webhookDeleted);
      await refreshConfig();
    } catch { setNotice(t.unavailable); } finally { setBusy(false); }
  }
  async function checkWebhook() {
    setBusy(true);
    try {
      const result = await webhookCall('GET');
      setWebhookRemote(result.data || null);
    } catch { setNotice(t.unavailable); } finally { setBusy(false); }
  }
  async function load(kind) {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller; setBusy(true); setNotice('');
    if (url.current) { URL.revokeObjectURL(url.current); url.current = ''; setQr(''); }
    try {
      const r = await fetch('/api/knjpro/' + kind, {credentials: 'same-origin', cache: 'no-store', signal: controller.signal});
      if (!r.ok) throw Error('Unavailable');
      if (kind === 'qr') {
        if (!r.headers.get('content-type')?.startsWith('image/png')) throw Error('Invalid QR');
        const blob = await r.blob(); if (controller.signal.aborted) return;
        url.current = URL.createObjectURL(blob); setQr(url.current);
      } else {
        const result = await r.json(); if (controller.signal.aborted) return;
        if (kind === 'status') setStatus(result.data); else setSettings(result.data);
      }
    } catch (e) { if (!controller.signal.aborted) { setNotice(t.unavailable); setStatus(null); setSettings(null); } }
    finally { if (!controller.signal.aborted) { active.current = null; setBusy(false); } }
  }

  return <div className="panel" style={{padding: 20, marginBottom: 18, display: 'grid', gap: 12}}>
    <h3>{t.title}</h3><p>{t.intro}</p>
    <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
      <button type="button" disabled={busy} onClick={() => load('status')}>{t.status}</button>
      <button type="button" disabled={busy || !status?.qr_available} onClick={() => load('qr')}>{t.qr}</button>
      <button type="button" disabled={busy} onClick={() => load('settings')}>{t.settings}</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {status && <p>{t.state}: {status.status}</p>}
    {settings && <p>{t.ai}: {settings.ai_enabled === true ? t.yes : t.no}</p>}
    {config && <div style={{display: 'grid', gap: 8, maxWidth: 560}}>
      <p>{config.enabled ? t.enabledOn : t.enabledOff} · {config.configured ? t.tokenSaved : t.tokenMissing}</p>
      <label>{t.companyId}<input value={form.knj_company_id} onChange={e => setForm({...form, knj_company_id: e.target.value})} inputMode="numeric"/></label>
      <label>{t.botId}<input value={form.bot_id} onChange={e => setForm({...form, bot_id: e.target.value})} inputMode="numeric"/></label>
      <label>{t.instanceId}<input value={form.instance_id} onChange={e => setForm({...form, instance_id: e.target.value})} inputMode="numeric"/></label>
      <label>{t.token}<input type="password" autoComplete="new-password" value={form.api_token} onChange={e => setForm({...form, api_token: e.target.value})}/></label>
      <label><input type="checkbox" checked={form.enabled} onChange={e => setForm({...form, enabled: e.target.checked})}/> {t.enable}</label>
      <button type="button" disabled={busy} onClick={saveConfig}>{t.save}</button>
      <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
        {['start', 'stop', 'restart', 'relink'].map(a => <button key={a} type="button" disabled={busy || !config.enabled} onClick={() => runAction(a)}>{a}</button>)}
      </div>
      <h4 style={{margin: '8px 0 0'}}>{t.messaging}</h4>
      <p>{config.messaging ? '● ' + t.messagingReady : '○ ' + t.messagingOff}<br/>
         {config.webhook_ready ? '● ' + t.webhookReady : '○ ' + t.webhookOff}</p>
      <label>{t.webhookUrl}<input value={webhookForm.url} onChange={e => setWebhookForm({...webhookForm, url: e.target.value})} inputMode="url"/></label>
      <label>{t.webhookSecret}<input type="password" autoComplete="new-password" value={webhookForm.secret} onChange={e => setWebhookForm({...webhookForm, secret: e.target.value})}/></label>
      <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
        <button type="button" disabled={busy || !config.messaging || webhookForm.secret.length < 16} onClick={registerWebhook}>{t.registerWebhook}</button>
        <button type="button" disabled={busy || !config.messaging} onClick={checkWebhook}>{t.checkWebhook}</button>
        <button type="button" disabled={busy || !config.webhook_configured} onClick={deleteWebhook}>{t.deleteWebhook}</button>
      </div>
      {webhookRemote !== undefined && <p>{t.webhookRemote}: {webhookRemote ? (webhookRemote.url || '') + ' · ' + (webhookRemote.enabled === false ? t.no : t.yes) : t.webhookNone}</p>}
    </div>}
    {qr && <div><img src={qr} alt="WhatsApp QR" style={{maxWidth: 240, width: '100%'}}/><p>{t.qrHint}</p></div>}
  </div>;
}
