import React, {useEffect, useRef, useState} from 'react';
import {rateLimitMessage} from './rate-limit.js';
import {companyAiName} from './message-identity.js';

const STRINGS = {
  es: {
    title: 'Proveedor adicional · KNJ BOT CLOUD',
    intro: 'Proveedor opcional de WhatsApp. Con la configuración completa (habilitado + instancia + token) puede elegirse como proveedor principal para enviar texto y multimedia desde Conversaciones, campañas, recordatorios y seguimientos; el webhook recibe mensajes, respuestas del bot y estados, y la IA puede pausarse por conversación o globalmente. Evolution y BuilderBot siguen disponibles.',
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
    serverDisabled: 'KNJPRO_ENABLED no está activo en el servidor: podés cargar y guardar la configuración, pero KNJ no va a funcionar hasta activarlo en las variables de entorno y redesplegar.',
    forbidden: 'Solo el propietario de la empresa puede configurar KNJ.',
    loadError: 'No se pudo leer la configuración KNJ del servidor. El formulario queda visible; reintentá en unos segundos.',
    missingTable: 'Falta aplicar scripts/knjpro.sql en la base de datos.',
    missingColumns: 'Falta aplicar scripts/knjpro-messaging.sql en la base de datos.',
    notConfigured: 'KNJ sin configurar: falta instancia o token (cargalos abajo).',
    companyDisabled: 'KNJ no está habilitado para esta empresa (activalo abajo y guardá).',
    loading: 'Consultando configuración…',
    discover: 'Detectar instancia', discovering: 'Detectando…', useInstance: 'Usar y guardar esta instancia',
    discoverNone: 'KNJ no devolvió instancias para esa empresa/bot. Revisá empresa, bot y que la clave tenga instances:read.',
    discoverFound: 'Instancias encontradas en KNJ', currentInstance: 'actual',
    confirmInstance: id => '¿Guardar la instancia ' + id + ' como instancia KNJ de esta empresa?',
    commercialPhone: 'Número comercial propio (recordatorios internos)', syncHistory: 'Sincronizar historial KNJ',
    confirmSync: '¿Traer contactos, nombres, números y respuestas del bot desde KNJ al CRM?',
    pauseAi: 'Pausar IA (todas las conversaciones)', resumeAi: 'Reactivar IA',
    followup: 'Seguimientos automáticos IA', confirmAi: name => '¿Cambiar el estado global de ' + name + '?',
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
    serverDisabled: 'KNJPRO_ENABLED não está ativo no servidor: você pode preencher e salvar a configuração, mas o KNJ só funcionará após ativá-lo nas variáveis de ambiente e redeployar.',
    forbidden: 'Somente o proprietário da empresa pode configurar o KNJ.',
    loadError: 'Não foi possível ler a configuração KNJ do servidor. O formulário continua visível; tente novamente em alguns segundos.',
    missingTable: 'Falta aplicar scripts/knjpro.sql no banco de dados.',
    missingColumns: 'Falta aplicar scripts/knjpro-messaging.sql no banco de dados.',
    notConfigured: 'KNJ não configurado: falta instância ou token (preencha abaixo).',
    companyDisabled: 'KNJ não está habilitado para esta empresa (ative abaixo e salve).',
    loading: 'Consultando configuração…',
    discover: 'Detectar instância', discovering: 'Detectando…', useInstance: 'Usar e salvar esta instância',
    discoverNone: 'O KNJ não retornou instâncias para essa empresa/bot. Confira empresa, bot e se a chave tem instances:read.',
    discoverFound: 'Instâncias encontradas no KNJ', currentInstance: 'atual',
    confirmInstance: id => 'Salvar a instância ' + id + ' como instância KNJ desta empresa?',
    commercialPhone: 'Número comercial próprio (lembretes internos)', syncHistory: 'Sincronizar histórico KNJ',
    confirmSync: 'Trazer contatos, nomes, números e respostas do bot do KNJ para o CRM?',
    pauseAi: 'Pausar IA (todas as conversas)', resumeAi: 'Reativar IA',
    followup: 'Follow-ups automáticos IA', confirmAi: name => 'Alterar o estado global da ' + name + '?',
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
    serverDisabled: 'KNJPRO_ENABLED is not active on the server: you can fill in and save the config, but KNJ will not work until it is enabled in the environment variables and redeployed.',
    forbidden: 'Only the company owner can configure KNJ.',
    loadError: 'Could not read the KNJ config from the server. The form stays visible; retry in a few seconds.',
    missingTable: 'scripts/knjpro.sql has not been applied to the database yet.',
    missingColumns: 'scripts/knjpro-messaging.sql has not been applied to the database yet.',
    notConfigured: 'KNJ not configured: instance or token missing (fill them in below).',
    companyDisabled: 'KNJ is not enabled for this company (enable it below and save).',
    loading: 'Loading config…',
    discover: 'Detect instance', discovering: 'Detecting…', useInstance: 'Use and save this instance',
    discoverNone: 'KNJ returned no instances for that company/bot. Check company, bot and that the key has instances:read.',
    discoverFound: 'Instances found in KNJ', currentInstance: 'current',
    confirmInstance: id => 'Save instance ' + id + ' as this company\'s KNJ instance?',
    commercialPhone: 'Own commercial number (internal reminders)', syncHistory: 'Sync KNJ history',
    confirmSync: 'Pull contacts, names, numbers and bot replies from KNJ into the CRM?',
    pauseAi: 'Pause AI (all conversations)', resumeAi: 'Resume AI',
    followup: 'Automatic AI follow-ups', confirmAi: name => 'Change the global ' + name + ' state?',
    webhookRemote: 'Webhook in KNJ', webhookNone: 'no webhook registered'
  }
};

export default function KnjproPanel({lang = 'es', companyName = null}) {
  const t = STRINGS[lang] || STRINGS.es;
  const aiName = companyAiName(companyName, lang);
  const [config, setConfig] = useState(null);
  const [configState, setConfigState] = useState('loading'); // loading|ready|forbidden|error
  const [form, setForm] = useState({knj_company_id: '', bot_id: '', instance_id: '', api_token: '', enabled: false, commercial_phone: ''});
  const [webhookForm, setWebhookForm] = useState({url: '', secret: ''});
  const [webhookRemote, setWebhookRemote] = useState(undefined);
  const [instances, setInstances] = useState(null);
  const [status, setStatus] = useState(null), [settings, setSettings] = useState(null);
  const [qr, setQr] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const active = useRef(null), url = useRef('');
  useEffect(() => () => { active.current?.abort(); if (url.current) URL.revokeObjectURL(url.current); }, []);

  function errorMessage(code, fallback) {
    if (code === 'knjpro_disabled') return t.serverDisabled;
    if (code === 'knjpro_not_configured') return t.notConfigured;
    if (code === 'knjpro_company_disabled') return t.companyDisabled;
    if (code === 'forbidden') return t.forbidden;
    if (code === 'RATE_LIMITED' || code === 'knjpro_rate_limited') return rateLimitMessage(lang);
    return fallback || t.unavailable;
  }
  async function responseError(r) {
    const body = await r.json().catch(() => null);
    return errorMessage(body?.code, body?.error);
  }
  async function refreshConfig() {
    try {
      const r = await fetch('/api/knjpro/config', {credentials: 'same-origin', cache: 'no-store'});
      if (!r.ok) { setConfigState(r.status === 403 ? 'forbidden' : 'error'); return null; }
      const c = await r.json();
      setConfig(c); setConfigState('ready');
      setForm(f => ({...f, knj_company_id: c.knj_company_id || '', bot_id: c.bot_id || '', instance_id: c.instance_id || '', enabled: !!c.enabled, commercial_phone: c.commercial_phone || ''}));
      setWebhookForm(f => ({...f, url: c.webhook_url || (window.location.origin + (c.webhook_endpoint || '/api/webhooks/knjpro'))}));
      return c;
    } catch { setConfigState('error'); return null; }
  }
  useEffect(() => { refreshConfig().catch(() => {}); }, []);

  async function saveConfig(override) {
    const payload = {...form, ...(override || {})};
    if (!override && !window.confirm(t.confirmSave)) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/config', {method: 'PUT', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...payload, confirm: true})});
      if (!r.ok) throw Error(await responseError(r));
      setForm(f => ({...f, ...payload, api_token: ''}));
      setNotice(t.saved);
      await refreshConfig();
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function discoverInstances() {
    setBusy(true); setNotice('');
    try {
      const q = new URLSearchParams();
      if (form.knj_company_id) q.set('knj_company_id', form.knj_company_id);
      if (form.bot_id) q.set('bot_id', form.bot_id);
      const r = await fetch('/api/knjpro/instances?' + q, {credentials: 'same-origin', cache: 'no-store'});
      if (!r.ok) throw Error(await responseError(r));
      const result = await r.json();
      setInstances(result.data || []);
      if (!(result.data || []).length) setNotice(t.discoverNone);
    } catch (e) { setInstances(null); setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function applyInstance(inst) {
    if (!window.confirm(t.confirmInstance(inst.id))) return;
    await saveConfig({instance_id: inst.id, knj_company_id: inst.company_id || form.knj_company_id, bot_id: inst.bot_id || form.bot_id});
  }
  async function runAction(action) {
    if (!window.confirm('¿Confirmás la acción ' + action + ' en la instancia KNJ?')) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/actions', {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, confirm: true})});
      if (!r.ok) throw Error(await responseError(r));
      setNotice('Acción ' + action + ' enviada.');
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function webhookCall(method, body) {
    const r = await fetch('/api/knjpro/webhook', {method, credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
    if (!r.ok) throw Error(await responseError(r));
    return r.json();
  }
  async function registerWebhook() {
    if (!window.confirm(t.confirmWebhook)) return;
    setBusy(true);
    try {
      const result = await webhookCall('PUT', {url: webhookForm.url, secret: webhookForm.secret, events: ['message.received', 'message.sent', 'message.status'], enabled: true, confirm: true});
      setWebhookForm(f => ({...f, secret: ''}));
      setNotice(t.webhookSaved + (result.message_sent_supported === false ? ' (message.sent aún no soportado por KNJ: las respuestas del bot llegan por sincronización de historial)' : ''));
      await refreshConfig();
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function deleteWebhook() {
    if (!window.confirm(t.confirmDeleteWebhook)) return;
    setBusy(true);
    try {
      await webhookCall('DELETE', {confirm: true});
      setWebhookRemote(null);
      setNotice(t.webhookDeleted);
      await refreshConfig();
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function checkWebhook() {
    setBusy(true);
    try {
      const result = await webhookCall('GET');
      setWebhookRemote(result.data || null);
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  const settingsData = settings?.settings && typeof settings.settings === 'object' ? settings.settings : settings;
  async function patchSettings(patch) {
    if (!window.confirm(t.confirmAi(aiName))) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/settings', {method: 'PATCH', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({confirm: true, settings: patch})});
      if (!r.ok) throw Error(await responseError(r));
      const result = await r.json();
      setSettings(result.data || result);
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function syncHistory() {
    if (!window.confirm(t.confirmSync)) return;
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/sync-history', {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({confirm: true})});
      if (!r.ok) throw Error(await responseError(r));
      const result = await r.json();
      if (result.skipped === 'throttled') {
        setNotice(t.syncHistory + ': ' + (lang === 'pt' ? 'sincronização recente, aguarde ~' : lang === 'en' ? 'recently synced, wait ~' : 'sincronización reciente, esperá ~') + (result.retry_after || 60) + ' s.');
      } else {
        setNotice(t.syncHistory + ': ' + result.conversations + ' conversaciones, ' + result.stored + ' mensajes nuevos.' +
          (result.partial ? (lang === 'pt' ? ' Parcial: limite de solicitações do KNJ, tente novamente em alguns segundos.' : lang === 'en' ? ' Partial: KNJ rate limit, try again in a few seconds.' : ' Parcial: límite de solicitudes de KNJ, reintentá en unos segundos.') : ''));
      }
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function load(kind) {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller; setBusy(true); setNotice('');
    if (url.current) { URL.revokeObjectURL(url.current); url.current = ''; setQr(''); }
    try {
      const r = await fetch('/api/knjpro/' + kind, {credentials: 'same-origin', cache: 'no-store', signal: controller.signal});
      if (!r.ok) throw Error(await responseError(r));
      if (kind === 'qr') {
        if (!r.headers.get('content-type')?.startsWith('image/png')) throw Error('Invalid QR');
        const blob = await r.blob(); if (controller.signal.aborted) return;
        url.current = URL.createObjectURL(blob); setQr(url.current);
      } else {
        const result = await r.json(); if (controller.signal.aborted) return;
        if (kind === 'status') setStatus(result.data); else setSettings(result.data);
      }
    } catch (e) { if (!controller.signal.aborted) { setNotice(e.message || t.unavailable); setStatus(null); setSettings(null); } }
    finally { if (!controller.signal.aborted) { active.current = null; setBusy(false); } }
  }

  const cfg = config || {enabled: false, configured: false, messaging: false, webhook_ready: false, webhook_configured: false};
  return <div className="panel" style={{padding: 20, marginBottom: 18, display: 'grid', gap: 12}}>
    <h3>{t.title}</h3><p>{t.intro}</p>
    <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
      <button type="button" disabled={busy} onClick={() => load('status')}>{t.status}</button>
      <button type="button" disabled={busy || !cfg.enabled} onClick={() => load('qr')}>{t.qr}</button>
      <button type="button" disabled={busy || !cfg.messaging} onClick={syncHistory}>{t.syncHistory}</button>
      <button type="button" disabled={busy} onClick={() => load('settings')}>{t.settings}</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {status && <p>{t.state}: {status.status}{status.phone ? ' · +' + status.phone : ''}</p>}
    {settingsData && <div style={{display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center'}}>
      <span>{aiName}: {settingsData.ai_enabled === true ? t.yes : t.no} · {t.followup}: {settingsData.conversation_settings?.followupEnabled === true ? t.yes : t.no}</span>
      <button type="button" disabled={busy} onClick={() => patchSettings({ai_enabled: settingsData.ai_enabled !== true})}>{(settingsData.ai_enabled === true ? t.pauseAi : t.resumeAi) + ' · ' + aiName}</button>
      <button type="button" disabled={busy} onClick={() => patchSettings({conversation_settings: {followupEnabled: settingsData.conversation_settings?.followupEnabled !== true}})}>{t.followup}: {settingsData.conversation_settings?.followupEnabled === true ? t.no : t.yes}</button>
    </div>}
    {configState === 'loading' && <p role="status">{t.loading}</p>}
    {configState === 'forbidden' && <p role="alert">{t.forbidden}</p>}
    {configState === 'error' && <p role="alert">{t.loadError}</p>}
    {config && config.server_enabled === false && <p role="alert">{t.serverDisabled}</p>}
    {config?.db_status === 'missing_table' && <p role="alert">{t.missingTable}</p>}
    {config?.db_status === 'missing_columns' && <p role="alert">{t.missingColumns}</p>}
    <div style={{display: 'grid', gap: 8, maxWidth: 560}}>
      <p>{cfg.enabled ? t.enabledOn : t.enabledOff} · {cfg.configured ? t.tokenSaved : t.tokenMissing}</p>
      <label>{t.companyId}<input value={form.knj_company_id} onChange={e => setForm({...form, knj_company_id: e.target.value})} inputMode="numeric"/></label>
      <label>{t.botId}<input value={form.bot_id} onChange={e => setForm({...form, bot_id: e.target.value})} inputMode="numeric"/></label>
      <label>{t.instanceId}<input value={form.instance_id} onChange={e => setForm({...form, instance_id: e.target.value})} inputMode="numeric"/></label>
      <div style={{display: 'grid', gap: 6}}>
        <button type="button" disabled={busy || !cfg.configured} onClick={discoverInstances}>{busy ? t.discovering : t.discover}</button>
        {instances && instances.length > 0 && <div style={{display: 'grid', gap: 6}}>
          <p style={{margin: 0}}>{t.discoverFound}:</p>
          {instances.map(inst => <div key={inst.id} style={{display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap'}}>
            <span>#{inst.id}{inst.name ? ' · ' + inst.name : ''} · {inst.status}{String(form.instance_id) === inst.id ? ' · ' + t.currentInstance : ''}</span>
            <button type="button" disabled={busy || String(form.instance_id) === inst.id} onClick={() => applyInstance(inst)}>{t.useInstance}</button>
          </div>)}
        </div>}
      </div>
      <label>{t.commercialPhone}<input value={form.commercial_phone} onChange={e => setForm({...form, commercial_phone: e.target.value})} inputMode="tel" placeholder="59894920949"/></label>
      <label>{t.token}<input type="password" autoComplete="new-password" value={form.api_token} onChange={e => setForm({...form, api_token: e.target.value})}/></label>
      <label><input type="checkbox" checked={form.enabled} onChange={e => setForm({...form, enabled: e.target.checked})}/> {t.enable}</label>
      <button type="button" disabled={busy} onClick={() => saveConfig()}>{t.save}</button>
      <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
        {['start', 'stop', 'restart', 'relink'].map(a => <button key={a} type="button" disabled={busy || !cfg.enabled} onClick={() => runAction(a)}>{a}</button>)}
      </div>
      <h4 style={{margin: '8px 0 0'}}>{t.messaging}</h4>
      <p>{cfg.messaging ? '● ' + t.messagingReady : '○ ' + t.messagingOff}<br/>
         {cfg.webhook_ready ? '● ' + t.webhookReady : '○ ' + t.webhookOff}</p>
      <label>{t.webhookUrl}<input value={webhookForm.url} onChange={e => setWebhookForm({...webhookForm, url: e.target.value})} inputMode="url"/></label>
      <label>{t.webhookSecret}<input type="password" autoComplete="new-password" value={webhookForm.secret} onChange={e => setWebhookForm({...webhookForm, secret: e.target.value})}/></label>
      <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
        <button type="button" disabled={busy || !cfg.messaging || webhookForm.secret.length < 16} onClick={registerWebhook}>{t.registerWebhook}</button>
        <button type="button" disabled={busy || !cfg.messaging} onClick={checkWebhook}>{t.checkWebhook}</button>
        <button type="button" disabled={busy || !cfg.webhook_configured} onClick={deleteWebhook}>{t.deleteWebhook}</button>
      </div>
      {webhookRemote !== undefined && <p>{t.webhookRemote}: {webhookRemote ? (webhookRemote.url || '') + ' · ' + (webhookRemote.enabled === false ? t.no : t.yes) : t.webhookNone}</p>}
    </div>
    {qr && <div><img src={qr} alt="WhatsApp QR" style={{maxWidth: 240, width: '100%'}}/><p>{t.qrHint}</p></div>}
  </div>;
}
