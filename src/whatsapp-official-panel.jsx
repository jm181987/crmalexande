import React, {useCallback, useEffect, useRef, useState} from 'react';
import {copyKnjKeyVerified} from './knj-key-copy.js';
import './whatsapp-official-panel.css';

// Official WhatsApp (Meta Cloud API) setup from Zarko, owner only: the
// panel is rendered only for the owner (Configuración -> Integraciones)
// and every /api/knjpro/whatsapp-channel* route answers 403 to
// manager/agent. The Meta token goes form -> Zarko server -> KNJ and is
// never stored in Zarko nor shown again; this component clears it from
// state as soon as KNJ answers.

const META_APP = '2494650774402155';
const metaUrl = path => 'https://developers.facebook.com/apps/' + META_APP + path;

const STRINGS = {
  es: {
    title: 'WhatsApp oficial (API de Meta)',
    intro: 'Elegí cómo se conecta el WhatsApp de esta empresa. Baileys QR sigue como hasta ahora; la API oficial usa el número verificado de Meta y Meta cobra por conversación.',
    loading: 'Consultando el estado en KNJ…',
    forbidden: 'Solo el propietario de la empresa puede configurar el WhatsApp oficial.',
    current: 'Actual',
    baileys: 'Baileys QR',
    baileysHelp: 'Conexión por código QR, como hasta ahora. Sin costo por conversación de Meta.',
    official: 'API oficial de Meta',
    officialHelp: 'Número verificado de Meta. Ventana de 24 h y plantillas para escribir fuera de ella.',
    statusTitle: 'Estado actual',
    providerBaileys: 'Proveedor actual: Baileys QR',
    providerOfficial: 'Proveedor actual: API oficial de Meta',
    providerUnknown: 'Proveedor actual: sin datos de KNJ todavía',
    connectedAs: (name, number) => 'Conectado' + (name ? ' como ' + name : '') + (number ? ' · ' + number : ''),
    notConnected: 'Todavía no está conectado por la API oficial.',
    missingWhat: 'Falta completar los pasos de abajo para conectar el número oficial.',
    lastTest: when => 'Última prueba: ' + when,
    lastError: msg => 'Último error: ' + msg,
    hasCredentials: 'KNJ ya tiene credenciales oficiales guardadas para este bot.',
    retry: 'Reintentar',
    refresh: 'Actualizar estado',
    unreachable: 'Sin conexión con KNJ en este momento. Revisá tu conexión y reintentá; si sigue, avisá a soporte KNJ. Nada se cambió.',
    notConfigured: {
      knjpro_disabled: 'KNJ no está activo en el servidor del CRM (KNJPRO_ENABLED). Pedí que lo activen y redesplieguen; después volvé acá.',
      company_disabled: 'Primero habilitá KNJ para esta empresa en el panel KNJ de arriba y guardá. Después volvé a este panel.',
      missing_token: 'Falta la credencial KNJ de esta empresa: cargá el token en el panel KNJ de arriba y guardá. Después volvé a este panel.',
      missing_instance: 'Falta elegir la instancia/bot KNJ de esta empresa en el panel KNJ de arriba y guardar. Después volvé a este panel.'
    },
    step1: 'En Meta: copiá el token y el ID del número',
    step1Items: [
      'Abrí «Configuración de la API» de WhatsApp en Meta (botón de abajo).',
      'Copiá el token de acceso (access token) y el ID del número de teléfono (phone number ID).',
      'Si querés, copiá todo junto tal como lo muestra Meta y pegalo en la caja del paso 2.'
    ],
    openApiSetup: 'Abrir «Configuración de la API» en Meta ↗',
    step2: 'Pegá acá',
    pasteAll: 'Pegá todo junto (opcional)',
    pasteAllHelp: 'Pegá acá todo lo que copiaste de Meta y KNJ extrae el token y el ID. O completá los dos campos de abajo.',
    token: 'Token de acceso de Meta',
    tokenHelp: 'El token no se guarda en Zarko: viaja directo a KNJ y no se vuelve a mostrar.',
    phoneId: 'ID del número de teléfono (phone number ID)',
    optional: 'Opcionales (solo si Meta te los pide)',
    wabaId: 'ID de la cuenta de WhatsApp Business (WABA ID)',
    appSecret: 'Secreto de la app (app secret)',
    openBasic: 'Abrir Configuración → Básica en Meta ↗',
    step3: 'Copiá esto en Meta (webhook)',
    step3Help: 'En Meta, en la configuración de WhatsApp, pegá esta URL de webhook y este token de verificación, y suscribite al campo messages.',
    openWaSettings: 'Abrir la configuración de WhatsApp en Meta ↗',
    webhookUrl: 'URL del webhook',
    verifyToken: 'Token de verificación',
    copy: 'Copiar',
    copied: 'Copiado ✓',
    copyUnverified: '⚠ No pude verificar la copia: el texto quedó seleccionado, copialo con Ctrl+C.',
    webhookPending: 'La URL y el token de verificación aparecen acá cuando KNJ los entrega (al conectar en el paso 4 volvé a este paso y copialos en Meta).',
    step4: 'Conectar y probar',
    step4Help: 'Un toque: KNJ prueba los datos con Meta y, si responden, guarda la conexión oficial para este bot.',
    connect: 'Conectar y probar',
    connecting: 'Conectando y probando con Meta…',
    connectedOk: '✓ WhatsApp oficial conectado y probado.',
    test: 'Probar conexión',
    testing: 'Probando…',
    testOk: '✓ Prueba correcta: Meta responde para este número.',
    needFields: 'Completá la caja «pegá todo junto» o el token + el ID del número (paso 2) y reintentá.',
    disconnect: 'Desconectar oficial y volver a Baileys QR',
    disconnectHelp: 'El bot vuelve a conectarse por QR (Baileys). Las credenciales oficiales dejan de usarse.',
    disconnectConfirm: '¿Seguro? El WhatsApp de esta empresa vuelve a Baileys QR.',
    disconnectYes: 'Sí, volver a Baileys QR',
    cancel: 'Cancelar',
    disconnectedOk: '✓ Listo: el bot volvió a Baileys QR.',
    errors: {
      knj_unauthorized: 'KNJ rechazó la credencial guardada de esta empresa. Revisá la conexión KNJ en el panel de arriba y reintentá.',
      knj_channel_unavailable: 'KNJ no encontró la instancia o todavía no tiene disponible el canal oficial. Revisá la instancia elegida en el panel KNJ de arriba.',
      knj_rejected: 'Meta no aceptó los datos. Revisá en el paso 2 que el token y el ID del número sean los de esta cuenta y reintentá.',
      RATE_LIMITED: 'Demasiadas solicitudes seguidas a KNJ. Esperá unos segundos y reintentá.',
      invalid_input: 'Revisá el paso 2: falta el token o el ID del número, o algún dato no tiene el formato esperado.',
      forbidden: 'Solo el propietario de la empresa puede hacer esto.',
      generic: 'No se pudo completar. Reintentá; si sigue, avisá a soporte KNJ.'
    }
  },
  pt: {
    title: 'WhatsApp oficial (API da Meta)',
    intro: 'Escolha como o WhatsApp desta empresa se conecta. O Baileys QR continua como até agora; a API oficial usa o número verificado da Meta e a Meta cobra por conversa.',
    loading: 'Consultando o status no KNJ…',
    forbidden: 'Somente o proprietário da empresa pode configurar o WhatsApp oficial.',
    current: 'Atual',
    baileys: 'Baileys QR',
    baileysHelp: 'Conexão por código QR, como até agora. Sem custo por conversa da Meta.',
    official: 'API oficial da Meta',
    officialHelp: 'Número verificado da Meta. Janela de 24 h e modelos para escrever fora dela.',
    statusTitle: 'Status atual',
    providerBaileys: 'Provedor atual: Baileys QR',
    providerOfficial: 'Provedor atual: API oficial da Meta',
    providerUnknown: 'Provedor atual: ainda sem dados do KNJ',
    connectedAs: (name, number) => 'Conectado' + (name ? ' como ' + name : '') + (number ? ' · ' + number : ''),
    notConnected: 'Ainda não está conectado pela API oficial.',
    missingWhat: 'Falta concluir os passos abaixo para conectar o número oficial.',
    lastTest: when => 'Último teste: ' + when,
    lastError: msg => 'Último erro: ' + msg,
    hasCredentials: 'O KNJ já tem credenciais oficiais salvas para este bot.',
    retry: 'Tentar de novo',
    refresh: 'Atualizar status',
    unreachable: 'Sem conexão com o KNJ neste momento. Verifique sua conexão e tente de novo; se continuar, avise o suporte KNJ. Nada foi alterado.',
    notConfigured: {
      knjpro_disabled: 'O KNJ não está ativo no servidor do CRM (KNJPRO_ENABLED). Peça para ativarem e fazerem novo deploy; depois volte aqui.',
      company_disabled: 'Primeiro habilite o KNJ para esta empresa no painel KNJ acima e salve. Depois volte a este painel.',
      missing_token: 'Falta a credencial KNJ desta empresa: preencha o token no painel KNJ acima e salve. Depois volte a este painel.',
      missing_instance: 'Falta escolher a instância/bot KNJ desta empresa no painel KNJ acima e salvar. Depois volte a este painel.'
    },
    step1: 'Na Meta: copie o token e o ID do número',
    step1Items: [
      'Abra «Configuração da API» do WhatsApp na Meta (botão abaixo).',
      'Copie o token de acesso (access token) e o ID do número de telefone (phone number ID).',
      'Se quiser, copie tudo junto como a Meta mostra e cole na caixa do passo 2.'
    ],
    openApiSetup: 'Abrir «Configuração da API» na Meta ↗',
    step2: 'Cole aqui',
    pasteAll: 'Cole tudo junto (opcional)',
    pasteAllHelp: 'Cole aqui tudo o que você copiou da Meta e o KNJ extrai o token e o ID. Ou preencha os dois campos abaixo.',
    token: 'Token de acesso da Meta',
    tokenHelp: 'O token não fica salvo no Zarko: vai direto para o KNJ e não aparece de novo.',
    phoneId: 'ID do número de telefone (phone number ID)',
    optional: 'Opcionais (só se a Meta pedir)',
    wabaId: 'ID da conta do WhatsApp Business (WABA ID)',
    appSecret: 'Segredo do app (app secret)',
    openBasic: 'Abrir Configurações → Básicas na Meta ↗',
    step3: 'Copie isto na Meta (webhook)',
    step3Help: 'Na Meta, nas configurações do WhatsApp, cole esta URL de webhook e este token de verificação, e assine o campo messages.',
    openWaSettings: 'Abrir as configurações do WhatsApp na Meta ↗',
    webhookUrl: 'URL do webhook',
    verifyToken: 'Token de verificação',
    copy: 'Copiar',
    copied: 'Copiado ✓',
    copyUnverified: '⚠ Não consegui verificar a cópia: o texto ficou selecionado, copie com Ctrl+C.',
    webhookPending: 'A URL e o token de verificação aparecem aqui quando o KNJ os entrega (ao conectar no passo 4, volte a este passo e copie na Meta).',
    step4: 'Conectar e testar',
    step4Help: 'Um toque: o KNJ testa os dados com a Meta e, se responderem, salva a conexão oficial para este bot.',
    connect: 'Conectar e testar',
    connecting: 'Conectando e testando com a Meta…',
    connectedOk: '✓ WhatsApp oficial conectado e testado.',
    test: 'Testar conexão',
    testing: 'Testando…',
    testOk: '✓ Teste correto: a Meta responde para este número.',
    needFields: 'Preencha a caixa «cole tudo junto» ou o token + o ID do número (passo 2) e tente de novo.',
    disconnect: 'Desconectar oficial e voltar ao Baileys QR',
    disconnectHelp: 'O bot volta a se conectar por QR (Baileys). As credenciais oficiais deixam de ser usadas.',
    disconnectConfirm: 'Tem certeza? O WhatsApp desta empresa volta ao Baileys QR.',
    disconnectYes: 'Sim, voltar ao Baileys QR',
    cancel: 'Cancelar',
    disconnectedOk: '✓ Pronto: o bot voltou ao Baileys QR.',
    errors: {
      knj_unauthorized: 'O KNJ recusou a credencial salva desta empresa. Verifique a conexão KNJ no painel acima e tente de novo.',
      knj_channel_unavailable: 'O KNJ não encontrou a instância ou ainda não tem o canal oficial disponível. Verifique a instância escolhida no painel KNJ acima.',
      knj_rejected: 'A Meta não aceitou os dados. Verifique no passo 2 se o token e o ID do número são os desta conta e tente de novo.',
      RATE_LIMITED: 'Muitas solicitações seguidas ao KNJ. Aguarde alguns segundos e tente de novo.',
      invalid_input: 'Verifique o passo 2: falta o token ou o ID do número, ou algum dado não tem o formato esperado.',
      forbidden: 'Somente o proprietário da empresa pode fazer isto.',
      generic: 'Não foi possível concluir. Tente de novo; se continuar, avise o suporte KNJ.'
    }
  },
  en: {
    title: 'Official WhatsApp (Meta API)',
    intro: 'Choose how this company WhatsApp connects. Baileys QR stays as it is; the official API uses the Meta verified number and Meta charges per conversation.',
    loading: 'Checking status in KNJ…',
    forbidden: 'Only the company owner can configure official WhatsApp.',
    current: 'Current',
    baileys: 'Baileys QR',
    baileysHelp: 'QR code connection, as until now. No Meta per-conversation cost.',
    official: 'Official Meta API',
    officialHelp: 'Meta verified number. 24 h window and templates outside it.',
    statusTitle: 'Current status',
    providerBaileys: 'Current provider: Baileys QR',
    providerOfficial: 'Current provider: official Meta API',
    providerUnknown: 'Current provider: no KNJ data yet',
    connectedAs: (name, number) => 'Connected' + (name ? ' as ' + name : '') + (number ? ' · ' + number : ''),
    notConnected: 'Not connected through the official API yet.',
    missingWhat: 'Complete the steps below to connect the official number.',
    lastTest: when => 'Last test: ' + when,
    lastError: msg => 'Last error: ' + msg,
    hasCredentials: 'KNJ already has official credentials saved for this bot.',
    retry: 'Retry',
    refresh: 'Refresh status',
    unreachable: 'No connection with KNJ right now. Check your connection and retry; if it persists, contact KNJ support. Nothing was changed.',
    notConfigured: {
      knjpro_disabled: 'KNJ is not active on the CRM server (KNJPRO_ENABLED). Ask for it to be enabled and redeployed, then come back.',
      company_disabled: 'First enable KNJ for this company in the KNJ panel above and save. Then come back to this panel.',
      missing_token: 'The KNJ credential for this company is missing: enter the token in the KNJ panel above and save. Then come back.',
      missing_instance: 'Choose the KNJ instance/bot for this company in the KNJ panel above and save. Then come back.'
    },
    step1: 'In Meta: copy the token and the number ID',
    step1Items: [
      'Open WhatsApp "API Setup" in Meta (button below).',
      'Copy the access token and the phone number ID.',
      'If you prefer, copy everything together as Meta shows it and paste it in the step 2 box.'
    ],
    openApiSetup: 'Open "API Setup" in Meta ↗',
    step2: 'Paste here',
    pasteAll: 'Paste everything together (optional)',
    pasteAllHelp: 'Paste everything you copied from Meta and KNJ extracts the token and ID. Or fill the two fields below.',
    token: 'Meta access token',
    tokenHelp: 'The token is not stored in Zarko: it goes straight to KNJ and is never shown again.',
    phoneId: 'Phone number ID',
    optional: 'Optional (only if Meta asks)',
    wabaId: 'WhatsApp Business account ID (WABA ID)',
    appSecret: 'App secret',
    openBasic: 'Open Settings → Basic in Meta ↗',
    step3: 'Copy this into Meta (webhook)',
    step3Help: 'In Meta WhatsApp settings, paste this webhook URL and verify token, and subscribe to the messages field.',
    openWaSettings: 'Open WhatsApp settings in Meta ↗',
    webhookUrl: 'Webhook URL',
    verifyToken: 'Verify token',
    copy: 'Copy',
    copied: 'Copied ✓',
    copyUnverified: '⚠ Could not verify the copy: the text is selected, copy it with Ctrl+C.',
    webhookPending: 'The URL and verify token appear here when KNJ provides them (after connecting in step 4, come back to this step and copy them into Meta).',
    step4: 'Connect and test',
    step4Help: 'One tap: KNJ tests the data with Meta and, if it answers, saves the official connection for this bot.',
    connect: 'Connect and test',
    connecting: 'Connecting and testing with Meta…',
    connectedOk: '✓ Official WhatsApp connected and tested.',
    test: 'Test connection',
    testing: 'Testing…',
    testOk: '✓ Test passed: Meta answers for this number.',
    needFields: 'Fill the "paste everything" box or the token + number ID (step 2) and retry.',
    disconnect: 'Disconnect official and go back to Baileys QR',
    disconnectHelp: 'The bot connects by QR again (Baileys). Official credentials stop being used.',
    disconnectConfirm: 'Are you sure? This company WhatsApp goes back to Baileys QR.',
    disconnectYes: 'Yes, back to Baileys QR',
    cancel: 'Cancel',
    disconnectedOk: '✓ Done: the bot is back on Baileys QR.',
    errors: {
      knj_unauthorized: 'KNJ rejected the saved credential for this company. Check the KNJ connection in the panel above and retry.',
      knj_channel_unavailable: 'KNJ did not find the instance or the official channel is not available yet. Check the instance chosen in the KNJ panel above.',
      knj_rejected: 'Meta did not accept the data. Check in step 2 that the token and number ID belong to this account and retry.',
      RATE_LIMITED: 'Too many requests in a row to KNJ. Wait a few seconds and retry.',
      invalid_input: 'Check step 2: the token or number ID is missing, or a value has an unexpected format.',
      forbidden: 'Only the company owner can do this.',
      generic: 'Could not complete. Retry; if it persists, contact KNJ support.'
    }
  }
};

export default function WhatsappOfficialPanel({lang = 'pt'}) {
  const t = STRINGS[lang] || STRINGS.pt;
  const [phase, setPhase] = useState('loading'); // loading|ok|not_configured|unreachable|forbidden|error
  const [reason, setReason] = useState(null);
  const [channel, setChannel] = useState(null);
  const [selected, setSelected] = useState(null); // 'baileys'|'official'
  const [form, setForm] = useState({paste_all: '', access_token: '', phone_number_id: '', waba_id: '', app_secret: ''});
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null); // {kind:'ok'|'error', text}
  const [copyState, setCopyState] = useState({}); // field -> 'copied'|'unverified'
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const inputs = useRef({});

  const errorText = useCallback((code) => t.errors[code] || t.errors.generic, [t]);

  const applyResult = useCallback((status, body) => {
    if (status === 403) { setPhase('forbidden'); return false; }
    if (body?.state === 'not_configured') {
      setPhase('not_configured'); setReason(body.reason || null); setChannel(null);
      return false;
    }
    if (body?.state === 'knj_unreachable') { setPhase('unreachable'); return false; }
    if (body?.state === 'ok') {
      setPhase('ok'); setChannel(body);
      setSelected(prev => prev || (body.provider === 'official' ? 'official' : 'baileys'));
      return true;
    }
    setNotice({kind: 'error', text: errorText(body?.code)});
    return false;
  }, [errorText]);

  const load = useCallback(async () => {
    setPhase('loading'); setNotice(null);
    try {
      const r = await fetch('/api/knjpro/whatsapp-channel',
        {credentials: 'same-origin', cache: 'no-store'});
      const body = await r.json().catch(() => null);
      if (!applyResult(r.status, body) && r.status >= 500 && body?.state !== 'knj_unreachable'
          && body?.state !== 'not_configured')
        setPhase('error');
    } catch { setPhase('unreachable'); }
  }, [applyResult]);

  useEffect(() => { load(); }, [load]);

  async function call(path, payload) {
    const r = await fetch('/api/knjpro/whatsapp-channel' + path, {
      method: 'POST', credentials: 'same-origin',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload || {})
    });
    const body = await r.json().catch(() => null);
    return {status: r.status, body};
  }

  async function connect() {
    if (busy) return;
    const payload = {};
    if (form.paste_all.trim()) payload.paste_all = form.paste_all.trim();
    if (form.access_token.trim()) payload.access_token = form.access_token.trim();
    if (form.phone_number_id.trim()) payload.phone_number_id = form.phone_number_id.trim();
    if (form.waba_id.trim()) payload.waba_id = form.waba_id.trim();
    if (form.app_secret.trim()) payload.app_secret = form.app_secret.trim();
    if (!payload.paste_all && !(payload.access_token && payload.phone_number_id)) {
      setNotice({kind: 'error', text: t.needFields});
      return;
    }
    setBusy('connect'); setNotice(null);
    try {
      const {status, body} = await call('/official', payload);
      // The Meta token never stays in this panel after the attempt.
      setForm(f => ({...f, paste_all: '', access_token: '', app_secret: ''}));
      if (applyResult(status, body)) {
        setSelected('official');
        setNotice({kind: 'ok', text: t.connectedOk});
      }
    } catch {
      setForm(f => ({...f, paste_all: '', access_token: '', app_secret: ''}));
      setPhase('unreachable');
    } finally { setBusy(''); }
  }

  async function testConnection() {
    if (busy) return;
    setBusy('test'); setNotice(null);
    try {
      const {status, body} = await call('/test', {});
      if (applyResult(status, body))
        setNotice({kind: body.connected ? 'ok' : 'error',
          text: body.connected ? t.testOk
            : (body.last_error?.message || t.notConnected)});
    } catch { setPhase('unreachable'); } finally { setBusy(''); }
  }

  async function disconnect() {
    if (busy) return;
    setBusy('disconnect'); setNotice(null);
    try {
      const {status, body} = await call('/disconnect', {confirm: true});
      if (applyResult(status, body)) {
        setSelected('baileys'); setConfirmDisconnect(false);
        setNotice({kind: 'ok', text: t.disconnectedOk});
      }
    } catch { setPhase('unreachable'); } finally { setBusy(''); }
  }

  async function copyField(field, value) {
    if (!value) return;
    const result = await copyKnjKeyVerified({key: value});
    if (result.verified) {
      setCopyState(s => ({...s, [field]: 'copied'}));
    } else {
      // Never claim "copiado" without reading the clipboard back:
      // select the text so a manual Ctrl+C copies exactly this value.
      const input = inputs.current[field];
      if (input) { input.focus(); input.select(); }
      setCopyState(s => ({...s, [field]: 'unverified'}));
    }
  }

  const provider = channel?.provider || null;
  const lastErrorText = channel?.last_error?.message || channel?.last_error?.code || null;
  const lastTestText = channel?.last_test_at
    ? new Date(channel.last_test_at).toLocaleString(lang) : null;
  const showSteps = phase === 'ok' && selected === 'official';
  const showDisconnect = phase === 'ok' && provider === 'official';

  return <section className="panel waof-panel" aria-label={t.title}>
    <h3>{t.title}</h3>
    <p>{t.intro}</p>

    {phase === 'loading' && <p role="status">{t.loading}</p>}
    {phase === 'forbidden' && <p role="alert" className="waof-error">{t.forbidden}</p>}
    {phase === 'not_configured' && <div role="alert" className="waof-alert">
      <p>{t.notConfigured[reason] || t.notConfigured.company_disabled}</p>
      <div className="waof-actions">
        <button type="button" className="waof-btn" onClick={load}>{t.retry}</button>
      </div>
    </div>}
    {(phase === 'unreachable' || phase === 'error') && <div role="alert" className="waof-error">
      <p>{t.unreachable}</p>
      <div className="waof-actions">
        <button type="button" className="waof-btn primary" onClick={load}>{t.retry}</button>
      </div>
    </div>}

    {phase === 'ok' && <>
      <div className="waof-status" role="status">
        <strong>{t.statusTitle}</strong>
        <p>{provider === 'official' ? t.providerOfficial
          : provider === 'baileys' ? t.providerBaileys : t.providerUnknown}</p>
        {provider === 'official' && channel.connected
          ? <p>{t.connectedAs(channel.verified_name, channel.verified_number)}</p>
          : provider === 'official'
            ? <p>{t.notConnected} {t.missingWhat}</p> : null}
        {channel.has_credentials && provider !== 'official' && <p>{t.hasCredentials}</p>}
        {lastTestText && <p>{t.lastTest(lastTestText)}</p>}
        {lastErrorText && <p>{t.lastError(lastErrorText)}</p>}
      </div>

      <div className="waof-cards" role="group" aria-label={t.title}>
        <button type="button" className="waof-card" aria-pressed={selected === 'baileys'}
          onClick={() => setSelected('baileys')}>
          <strong>{t.baileys}</strong>
          {provider === 'baileys' && <span className="waof-badge">{t.current}</span>}
          <span>{t.baileysHelp}</span>
        </button>
        <button type="button" className="waof-card" aria-pressed={selected === 'official'}
          onClick={() => setSelected('official')}>
          <strong>{t.official}</strong>
          {provider === 'official' && <span className="waof-badge">{t.current}</span>}
          <span>{t.officialHelp}</span>
        </button>
      </div>

      {notice && <p role={notice.kind === 'ok' ? 'status' : 'alert'}
        className={notice.kind === 'ok' ? 'waof-ok' : 'waof-error'}>{notice.text}</p>}

      {showSteps && <ol className="waof-steps">
        <li className="waof-step">
          <h4><span className="waof-step-num">1</span>{t.step1}</h4>
          <ul>{t.step1Items.map(item => <li key={item}>{item}</li>)}</ul>
          <div className="waof-actions">
            <a className="waof-btn waof-meta-link" href={metaUrl('/whatsapp-business/wa-dev-console/')}
              target="_blank" rel="noopener noreferrer">{t.openApiSetup}</a>
          </div>
        </li>
        <li className="waof-step">
          <h4><span className="waof-step-num">2</span>{t.step2}</h4>
          <div className="waof-field">
            <label htmlFor="waof-paste-all">{t.pasteAll}</label>
            <textarea id="waof-paste-all" autoComplete="off" value={form.paste_all}
              onChange={e => setForm({...form, paste_all: e.target.value})}/>
            <p>{t.pasteAllHelp}</p>
          </div>
          <div className="waof-field">
            <label htmlFor="waof-token">{t.token}</label>
            <input id="waof-token" type="password" autoComplete="new-password"
              value={form.access_token}
              onChange={e => setForm({...form, access_token: e.target.value})}/>
            <p>{t.tokenHelp}</p>
          </div>
          <div className="waof-field">
            <label htmlFor="waof-phone-id">{t.phoneId}</label>
            <input id="waof-phone-id" inputMode="numeric" autoComplete="off"
              value={form.phone_number_id}
              onChange={e => setForm({...form, phone_number_id: e.target.value.replace(/[^\d]/g, '')})}/>
          </div>
          <details className="waof-optional">
            <summary>{t.optional}</summary>
            <div className="waof-field">
              <label htmlFor="waof-waba-id">{t.wabaId}</label>
              <input id="waof-waba-id" inputMode="numeric" autoComplete="off"
                value={form.waba_id}
                onChange={e => setForm({...form, waba_id: e.target.value.replace(/[^\d]/g, '')})}/>
            </div>
            <div className="waof-field">
              <label htmlFor="waof-app-secret">{t.appSecret}</label>
              <input id="waof-app-secret" type="password" autoComplete="new-password"
                value={form.app_secret}
                onChange={e => setForm({...form, app_secret: e.target.value})}/>
            </div>
            <div className="waof-actions">
              <a className="waof-btn waof-meta-link" href={metaUrl('/settings/basic/')}
                target="_blank" rel="noopener noreferrer">{t.openBasic}</a>
            </div>
          </details>
        </li>
        <li className="waof-step">
          <h4><span className="waof-step-num">3</span>{t.step3}</h4>
          <p>{t.step3Help}</p>
          {channel.webhook_url || channel.verify_token ? <>
            {channel.webhook_url && <div className="waof-copy-row">
              <div className="waof-field">
                <label htmlFor="waof-webhook-url">{t.webhookUrl}</label>
                <input id="waof-webhook-url" readOnly value={channel.webhook_url}
                  ref={el => { inputs.current.webhook_url = el; }}/>
              </div>
              <button type="button" className="waof-btn"
                onClick={() => copyField('webhook_url', channel.webhook_url)}>
                {copyState.webhook_url === 'copied' ? t.copied : t.copy}</button>
              {copyState.webhook_url === 'unverified' && <p role="alert">{t.copyUnverified}</p>}
            </div>}
            {channel.verify_token && <div className="waof-copy-row">
              <div className="waof-field">
                <label htmlFor="waof-verify-token">{t.verifyToken}</label>
                <input id="waof-verify-token" readOnly value={channel.verify_token}
                  ref={el => { inputs.current.verify_token = el; }}/>
              </div>
              <button type="button" className="waof-btn"
                onClick={() => copyField('verify_token', channel.verify_token)}>
                {copyState.verify_token === 'copied' ? t.copied : t.copy}</button>
              {copyState.verify_token === 'unverified' && <p role="alert">{t.copyUnverified}</p>}
            </div>}
          </> : <p>{t.webhookPending}</p>}
          <div className="waof-actions">
            <a className="waof-btn waof-meta-link" href={metaUrl('/whatsapp-business/wa-settings/')}
              target="_blank" rel="noopener noreferrer">{t.openWaSettings}</a>
          </div>
        </li>
        <li className="waof-step">
          <h4><span className="waof-step-num">4</span>{t.step4}</h4>
          <p>{t.step4Help}</p>
          <div className="waof-actions">
            <button type="button" className="waof-btn primary" disabled={!!busy}
              onClick={connect}>{busy === 'connect' ? t.connecting : t.connect}</button>
            {(provider === 'official' || channel.has_credentials) &&
              <button type="button" className="waof-btn" disabled={!!busy}
                onClick={testConnection}>{busy === 'test' ? t.testing : t.test}</button>}
            <button type="button" className="waof-btn" disabled={!!busy}
              onClick={load}>{t.refresh}</button>
          </div>
        </li>
      </ol>}

      {selected === 'baileys' && provider !== 'official' && <div className="waof-actions">
        <button type="button" className="waof-btn" disabled={!!busy}
          onClick={load}>{t.refresh}</button>
      </div>}

      {showDisconnect && <div className="waof-step">
        <h4>{t.disconnect}</h4>
        <p>{t.disconnectHelp}</p>
        {!confirmDisconnect
          ? <div className="waof-actions">
              <button type="button" className="waof-btn danger" disabled={!!busy}
                onClick={() => setConfirmDisconnect(true)}>{t.disconnect}</button>
            </div>
          : <>
              <p role="alert">{t.disconnectConfirm}</p>
              <div className="waof-actions">
                <button type="button" className="waof-btn danger" disabled={!!busy}
                  onClick={disconnect}>{t.disconnectYes}</button>
                <button type="button" className="waof-btn" disabled={!!busy}
                  onClick={() => setConfirmDisconnect(false)}>{t.cancel}</button>
              </div>
            </>}
      </div>}
    </>}
  </section>;
}
