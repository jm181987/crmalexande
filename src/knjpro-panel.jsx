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
    save: 'Guardar configuración KNJ', saved: 'Configuración KNJ guardada.', historyImported: (c, m) => ' Historial importado: ' + c + ' conversaciones, ' + m + ' mensajes nuevos; ya se ven en Conversaciones.', historySyncFailed: ' No se pudo importar el historial automáticamente: usá «Sincronizar historial KNJ».', webhookPending: ' El webhook no quedó registrado automáticamente: usá «Reintentar registro del webhook» abajo.', webhookAuto: ' Webhook registrado automáticamente: los mensajes nuevos llegan en vivo.', webhookAutoFailed: m => ' No se pudo registrar el webhook automáticamente' + (m ? ' (' + m + ')' : '') + ': la configuración quedó guardada, reintentá abajo.',
    confirmSave: '¿Guardar la configuración KNJ de esta empresa?',
    messaging: 'Mensajería', messagingReady: 'Lista para enviar (configuración completa)',
    messagingOff: 'No lista: falta habilitar, instancia o token',
    webhookReady: 'Webhook listo para recibir', webhookOff: 'Webhook sin secreto guardado',
    webhookUrl: 'URL del webhook (la que KNJ debe llamar)',
    webhookSecret: 'Secreto del webhook (solo para guardar/reemplazar, mín. 16 caracteres)',
    registerWebhook: 'Reintentar registro del webhook', deleteWebhook: 'Quitar webhook',
    checkWebhook: 'Consultar webhook en KNJ',
    webhookSaved: 'Webhook registrado en KNJ y secreto guardado.',
    webhookDeleted: 'Webhook eliminado.',
    confirmWebhook: '¿Registrar este webhook en la instancia KNJ?',
    confirmDeleteWebhook: '¿Eliminar el webhook de la instancia KNJ?',
    serverDisabled: 'KNJPRO_ENABLED no está activo en el servidor: podés cargar y guardar la configuración, pero KNJ no va a funcionar hasta activarlo en las variables de entorno y redesplegar.',
    forbidden: 'Solo el propietario de la empresa o un administrador global en modo soporte puede configurar KNJ.',
    globalAdminBanner: company => '🛡️ Estás configurando KNJ como administrador global en modo soporte' + (company ? ' para ' + company : ' para esta empresa') + '. Los cambios quedan auditados a tu nombre y solo afectan a esta empresa.',
    actorOwner: 'propietario', actorGlobalAdmin: 'administrador global en modo soporte',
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
    pickCompany: 'Empresa KNJ', pickBot: 'Bot', pickInstance: 'Instancia',
    choose: 'Elegir…', refreshOptions: 'Actualizar opciones', loadingOptions: 'Cargando opciones de KNJ…',
    manualIds: 'Cargar IDs a mano (avanzado)', hideManual: 'Ocultar carga manual',
    optionsHint: 'Elegí empresa, bot e instancia de la lista y guardá. Las opciones son las que ve el token guardado.',
    saveTokenFirst: 'Guardá primero el token y después actualizá las opciones para elegir empresa, bot e instancia.',
    noCompanies: 'KNJ no devolvió empresas para este token.', noBots: 'No hay bots para la empresa elegida.',
    noInstances: 'No hay instancias para el bot elegido.', notInList: 'guardado, no está en la lista',
    scopeError: scope => 'El token no tiene permiso ' + scope + ': pedilo en la clave API de KNJ o cargá los IDs a mano.',
    optionsError: 'No se pudieron cargar las opciones de KNJ. Podés reintentar o cargar los IDs a mano.',
    fromBots: 'Instancias tomadas de la lista de bots (el token no tiene instances:read).',
    webhookRemote: 'Webhook en KNJ', webhookNone: 'sin webhook registrado',
    globalKeyWarning: count => '⚠️ Clave global KNJ: este token puede ver y operar TODAS las empresas KNJ' + (count ? ' (' + count + ' visibles)' : '') + '. Guardá con cuidado: esta empresa del CRM va a operar solo la empresa/bot/instancia que elijas y guardes acá, pero quien tenga esta clave puede operar las demás. No la compartas.',
    globalKeyHint: 'Si pegás una clave global KNJ, los selectores van a listar todas las empresas KNJ. Elegí la de esta empresa del CRM y guardá con cuidado.',
    confirmGlobalSave: (company, bot) => '⚠️ Clave global: vas a guardar ' + company + ' / ' + bot + ' como empresa/bot KNJ de esta empresa del CRM. ¿Confirmás?',
    companyKey: 'Clave de empresa KNJ: solo ve su propia empresa.',
    auditLine: (who, when, company, bot, scope, actor) => 'Última configuración KNJ: ' + who + (actor ? ' (' + actor + ')' : '') + ' · ' + when + ' · ' + company + ' / ' + bot + (scope ? ' · clave ' + scope : ''),
    auditUnknown: 'sin registro'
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
    save: 'Salvar configuração KNJ', saved: 'Configuração KNJ salva.', historyImported: (c, m) => ' Histórico importado: ' + c + ' conversas, ' + m + ' mensagens novas; já aparecem em Conversas.', historySyncFailed: ' Não foi possível importar o histórico automaticamente: use «Sincronizar histórico KNJ».', webhookPending: ' O webhook não foi registrado automaticamente: use «Tentar registrar o webhook de novo» abaixo.', webhookAuto: ' Webhook registrado automaticamente: as mensagens novas chegam ao vivo.', webhookAutoFailed: m => ' Não foi possível registrar o webhook automaticamente' + (m ? ' (' + m + ')' : '') + ': a configuração ficou salva, tente de novo abaixo.',
    confirmSave: 'Salvar a configuração KNJ desta empresa?',
    messaging: 'Mensageria', messagingReady: 'Pronta para enviar (configuração completa)',
    messagingOff: 'Não pronta: falta habilitar, instância ou token',
    webhookReady: 'Webhook pronto para receber', webhookOff: 'Webhook sem segredo salvo',
    webhookUrl: 'URL do webhook (a que o KNJ deve chamar)',
    webhookSecret: 'Segredo do webhook (só para salvar/substituir, mín. 16 caracteres)',
    registerWebhook: 'Tentar registrar o webhook de novo', deleteWebhook: 'Remover webhook',
    checkWebhook: 'Consultar webhook no KNJ',
    webhookSaved: 'Webhook registrado no KNJ e segredo salvo.',
    webhookDeleted: 'Webhook removido.',
    confirmWebhook: 'Registrar este webhook na instância KNJ?',
    confirmDeleteWebhook: 'Remover o webhook da instância KNJ?',
    serverDisabled: 'KNJPRO_ENABLED não está ativo no servidor: você pode preencher e salvar a configuração, mas o KNJ só funcionará após ativá-lo nas variáveis de ambiente e redeployar.',
    forbidden: 'Somente o proprietário da empresa ou um administrador global em modo suporte pode configurar o KNJ.',
    globalAdminBanner: company => '🛡️ Você está configurando o KNJ como administrador global em modo suporte' + (company ? ' para ' + company : ' para esta empresa') + '. As alterações ficam auditadas em seu nome e só afetam esta empresa.',
    actorOwner: 'proprietário', actorGlobalAdmin: 'administrador global em modo suporte',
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
    pickCompany: 'Empresa KNJ', pickBot: 'Bot', pickInstance: 'Instância',
    choose: 'Escolher…', refreshOptions: 'Atualizar opções', loadingOptions: 'Carregando opções do KNJ…',
    manualIds: 'Preencher IDs à mão (avançado)', hideManual: 'Ocultar preenchimento manual',
    optionsHint: 'Escolha empresa, bot e instância da lista e salve. As opções são as que o token salvo enxerga.',
    saveTokenFirst: 'Salve primeiro o token e depois atualize as opções para escolher empresa, bot e instância.',
    noCompanies: 'O KNJ não retornou empresas para este token.', noBots: 'Não há bots para a empresa escolhida.',
    noInstances: 'Não há instâncias para o bot escolhido.', notInList: 'salvo, não está na lista',
    scopeError: scope => 'O token não tem permissão ' + scope + ': peça na chave API do KNJ ou preencha os IDs à mão.',
    optionsError: 'Não foi possível carregar as opções do KNJ. Tente de novo ou preencha os IDs à mão.',
    fromBots: 'Instâncias tiradas da lista de bots (o token não tem instances:read).',
    webhookRemote: 'Webhook no KNJ', webhookNone: 'sem webhook registrado',
    globalKeyWarning: count => '⚠️ Chave global KNJ: este token pode ver e operar TODAS as empresas KNJ' + (count ? ' (' + count + ' visíveis)' : '') + '. Salve com cuidado: esta empresa do CRM vai operar só a empresa/bot/instância que você escolher e salvar aqui, mas quem tiver esta chave pode operar as demais. Não compartilhe.',
    globalKeyHint: 'Se colar uma chave global KNJ, os seletores vão listar todas as empresas KNJ. Escolha a desta empresa do CRM e salve com cuidado.',
    confirmGlobalSave: (company, bot) => '⚠️ Chave global: você vai salvar ' + company + ' / ' + bot + ' como empresa/bot KNJ desta empresa do CRM. Confirmar?',
    companyKey: 'Chave de empresa KNJ: só enxerga a própria empresa.',
    auditLine: (who, when, company, bot, scope, actor) => 'Última configuração KNJ: ' + who + (actor ? ' (' + actor + ')' : '') + ' · ' + when + ' · ' + company + ' / ' + bot + (scope ? ' · chave ' + scope : ''),
    auditUnknown: 'sem registro'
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
    save: 'Save KNJ config', saved: 'KNJ config saved.', historyImported: (c, m) => ' History imported: ' + c + ' conversations, ' + m + ' new messages; they now show in Conversations.', historySyncFailed: ' History could not be imported automatically: use “Sync KNJ history”.', webhookPending: ' The webhook was not registered automatically: use “Retry webhook registration” below.', webhookAuto: ' Webhook registered automatically: new messages arrive live.', webhookAutoFailed: m => ' The webhook could not be registered automatically' + (m ? ' (' + m + ')' : '') + ': the config was saved, retry below.',
    confirmSave: 'Save the KNJ config for this company?',
    messaging: 'Messaging', messagingReady: 'Ready to send (complete config)',
    messagingOff: 'Not ready: enable it and set instance and token',
    webhookReady: 'Webhook ready to receive', webhookOff: 'Webhook secret not saved',
    webhookUrl: 'Webhook URL (the one KNJ must call)',
    webhookSecret: 'Webhook secret (only to save/replace, min. 16 characters)',
    registerWebhook: 'Retry webhook registration', deleteWebhook: 'Remove webhook',
    checkWebhook: 'Check webhook in KNJ',
    webhookSaved: 'Webhook registered in KNJ and secret saved.',
    webhookDeleted: 'Webhook removed.',
    confirmWebhook: 'Register this webhook on the KNJ instance?',
    confirmDeleteWebhook: 'Remove the webhook from the KNJ instance?',
    serverDisabled: 'KNJPRO_ENABLED is not active on the server: you can fill in and save the config, but KNJ will not work until it is enabled in the environment variables and redeployed.',
    forbidden: 'Only the company owner or a global administrator in support mode can configure KNJ.',
    globalAdminBanner: company => '🛡️ You are configuring KNJ as a global administrator in support mode' + (company ? ' for ' + company : ' for this company') + '. Changes are audited under your name and only affect this company.',
    actorOwner: 'owner', actorGlobalAdmin: 'global administrator in support mode',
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
    pickCompany: 'KNJ company', pickBot: 'Bot', pickInstance: 'Instance',
    choose: 'Choose…', refreshOptions: 'Refresh options', loadingOptions: 'Loading KNJ options…',
    manualIds: 'Type IDs by hand (advanced)', hideManual: 'Hide manual entry',
    optionsHint: 'Pick company, bot and instance from the list, then save. Options are what the saved token can see.',
    saveTokenFirst: 'Save the token first, then refresh options to pick company, bot and instance.',
    noCompanies: 'KNJ returned no companies for this token.', noBots: 'No bots for the chosen company.',
    noInstances: 'No instances for the chosen bot.', notInList: 'saved, not in the list',
    scopeError: scope => 'The token lacks the ' + scope + ' permission: add it to the KNJ API key or type the IDs by hand.',
    optionsError: 'Could not load KNJ options. Retry or type the IDs by hand.',
    fromBots: 'Instances taken from the bot list (the token lacks instances:read).',
    webhookRemote: 'Webhook in KNJ', webhookNone: 'no webhook registered',
    globalKeyWarning: count => '⚠️ Global KNJ key: this token can see and operate ALL KNJ companies' + (count ? ' (' + count + ' visible)' : '') + '. Save carefully: this CRM company will operate only the company/bot/instance you pick and save here, but anyone holding this key can operate the others. Do not share it.',
    globalKeyHint: 'If you paste a global KNJ key, the selectors will list every KNJ company. Pick this CRM company\'s one and save carefully.',
    confirmGlobalSave: (company, bot) => '⚠️ Global key: you are about to save ' + company + ' / ' + bot + ' as this CRM company\'s KNJ company/bot. Confirm?',
    companyKey: 'KNJ company key: it only sees its own company.',
    auditLine: (who, when, company, bot, scope, actor) => 'Last KNJ config: ' + who + (actor ? ' (' + actor + ')' : '') + ' · ' + when + ' · ' + company + ' / ' + bot + (scope ? ' · ' + scope + ' key' : ''),
    auditUnknown: 'no record'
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
  const [options, setOptions] = useState(null);
  const [optionsBusy, setOptionsBusy] = useState(false);
  const [manual, setManual] = useState(false);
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
      if (c.configured) loadOptions(false).catch(() => {});
      return c;
    } catch { setConfigState('error'); return null; }
  }
  useEffect(() => { refreshConfig().catch(() => {}); }, []);

  const isGlobalKey = options?.global_key === true || options?.key_scope === 'global' ||
    config?.global_key === true || config?.key_scope === 'global';
  async function saveConfig(override) {
    const payload = {...form, ...(override || {})};
    if (!override) {
      const company = (options?.companies || []).find(c => String(c.id) === String(payload.knj_company_id));
      const bot = (options?.bots || []).find(b => String(b.id) === String(payload.bot_id));
      const question = isGlobalKey
        ? t.confirmGlobalSave(company ? optLabel(company) : '#' + (payload.knj_company_id || '?'),
            bot ? optLabel(bot) : '#' + (payload.bot_id || '?'))
        : t.confirmSave;
      if (!window.confirm(question)) return;
    }
    setBusy(true);
    try {
      const r = await fetch('/api/knjpro/config', {method: 'PUT', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...payload, confirm: true, webhook_url: webhookForm.url || (window.location.origin + '/api/webhooks/knjpro')})});
      if (!r.ok) throw Error(await responseError(r));
      const result = await r.json().catch(() => null);
      setForm(f => ({...f, ...payload, api_token: ''}));
      setNotice(t.saved +
        (result?.history_sync && !result.history_sync.error
          ? t.historyImported(result.history_sync.conversations || 0, result.history_sync.stored || 0)
          : result?.history_sync?.error ? t.historySyncFailed : '') +
        (['registered','already_registered'].includes(result?.webhook_auto?.status) ? t.webhookAuto : result?.webhook_auto ? t.webhookAutoFailed(result.webhook_auto.message) : result?.webhook_pending ? t.webhookPending : ''));
      await refreshConfig();
    } catch (e) { setNotice(e.message || t.unavailable); } finally { setBusy(false); }
  }
  async function loadOptions(refresh) {
    setOptionsBusy(true);
    try {
      const r = await fetch('/api/knjpro/options' + (refresh ? '?refresh=1' : ''), {credentials: 'same-origin', cache: 'no-store'});
      if (!r.ok) throw Error(await responseError(r));
      setOptions(await r.json());
    } catch (e) { setOptions({companies: [], bots: [], instances: [], errors: {load: 'unavailable'}}); }
    finally { setOptionsBusy(false); }
  }
  const optLabel = o => (o.name ? o.name + ' · ' : '') + '#' + o.id + (o.status ? ' · ' + o.status : '');
  const botsForCompany = (options?.bots || []).filter(b => !form.knj_company_id || String(b.company_id) === String(form.knj_company_id));
  const instancesForBot = (options?.instances || []).filter(i => !form.bot_id || String(i.bot_id || i.id) === String(form.bot_id));
  function pickCompany(id) {
    const bots = (options?.bots || []).filter(b => String(b.company_id) === String(id));
    const keepBot = bots.some(b => String(b.id) === String(form.bot_id));
    setForm(f => ({...f, knj_company_id: id,
      bot_id: keepBot ? f.bot_id : (bots.length === 1 ? bots[0].id : ''),
      instance_id: keepBot ? f.instance_id : (bots.length === 1 ? bots[0].id : '')}));
  }
  function pickBot(id) {
    const bot = (options?.bots || []).find(b => String(b.id) === String(id));
    const inst = (options?.instances || []).find(i => String(i.bot_id || i.id) === String(id));
    // In KNJ the instance is the local bot: same ID.
    setForm(f => ({...f, bot_id: id, instance_id: inst ? inst.id : id,
      knj_company_id: bot?.company_id || f.knj_company_id}));
  }
  function pickInstance(id) {
    const inst = (options?.instances || []).find(i => String(i.id) === String(id));
    setForm(f => ({...f, instance_id: id,
      bot_id: inst?.bot_id || f.bot_id,
      knj_company_id: inst?.company_id || f.knj_company_id}));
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
      const secret = webhookForm.secret.length >= 16 ? webhookForm.secret : [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
      const result = await webhookCall('PUT', {url: webhookForm.url, secret, events: ['message.received', 'message.sent', 'message.status', 'message.reaction', 'message.edited', 'message.deleted', 'appointment.created', 'appointment.updated', 'appointment.cancelled'], enabled: true, confirm: true});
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
    {config?.actor?.mode === 'global_admin_support' && <p role="alert" style={{margin: 0, padding: '10px 12px', border: '1px solid #b45309', borderRadius: 8, background: 'rgba(245,158,11,.14)'}}>{t.globalAdminBanner(companyName)}</p>}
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
    <div style={{display: 'grid', gap: 8, maxWidth: 720}}>
      <p>{cfg.enabled ? t.enabledOn : t.enabledOff} · {cfg.configured ? t.tokenSaved : t.tokenMissing}</p>
      <p style={{margin: 0}}>{t.optionsHint}</p>
      {isGlobalKey && <p role="alert" style={{margin: 0, padding: '10px 12px', border: '1px solid #b45309', borderRadius: 8, background: 'rgba(245,158,11,.14)'}}>{t.globalKeyWarning(options?.visible_company_count || 0)}</p>}
      {!isGlobalKey && options?.key_scope === 'company' && <p role="status" style={{margin: 0}}>{t.companyKey}</p>}
      {config?.audit && <p role="status" style={{margin: 0}}>{t.auditLine(
        config.audit.configured_by_name || config.audit.configured_by_email || t.auditUnknown,
        config.audit.configured_at ? new Date(config.audit.configured_at).toLocaleString(lang) : t.auditUnknown,
        (config.knj_company_name ? config.knj_company_name + ' ' : '') + '#' + (config.audit.knj_company_id || config.knj_company_id || '?'),
        (config.bot_name ? config.bot_name + ' ' : '') + '#' + (config.audit.bot_id || config.bot_id || '?'),
        config.audit.key_scope || config.key_scope || '',
        config.audit.actor_mode === 'global_admin_support' ? t.actorGlobalAdmin : config.audit.actor_mode === 'owner' ? t.actorOwner : '')}</p>}
      {!cfg.configured && <p role="status" style={{margin: 0}}>{t.saveTokenFirst}</p>}
      {options?.errors?.companies?.startsWith('forbidden_scope') && <p role="alert" style={{margin: 0}}>{t.scopeError('companies:read')}</p>}
      {options?.errors?.bots === 'forbidden_scope' && <p role="alert" style={{margin: 0}}>{t.scopeError('bots:read')}</p>}
      {options?.errors?.instances === 'forbidden_scope' && <p role="alert" style={{margin: 0}}>{t.scopeError('instances:read')}</p>}
      {options?.instances_from_bots && options?.errors?.instances?.includes('forbidden') && <p role="status" style={{margin: 0}}>{t.fromBots}</p>}
      {options?.errors?.load && <p role="alert" style={{margin: 0}}>{t.optionsError}</p>}
      {options && !options.companies.length && !options.errors?.load && <p role="status" style={{margin: 0}}>{t.noCompanies}</p>}
      <label>{t.pickCompany}
        <select value={form.knj_company_id || ''} disabled={busy || optionsBusy || !cfg.configured}
          onChange={e => pickCompany(e.target.value)}
          style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}>
          <option value="">{optionsBusy ? t.loadingOptions : t.choose}</option>
          {form.knj_company_id && !(options?.companies || []).some(c => String(c.id) === String(form.knj_company_id)) &&
            <option value={form.knj_company_id}>#{form.knj_company_id} · {t.notInList}</option>}
          {(options?.companies || []).map(c => <option key={c.id} value={c.id}>{optLabel(c)}</option>)}
        </select></label>
      <label>{t.pickBot}
        <select value={form.bot_id || ''} disabled={busy || optionsBusy || !cfg.configured}
          onChange={e => pickBot(e.target.value)}
          style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}>
          <option value="">{optionsBusy ? t.loadingOptions : t.choose}</option>
          {form.bot_id && !botsForCompany.some(b => String(b.id) === String(form.bot_id)) &&
            <option value={form.bot_id}>#{form.bot_id} · {t.notInList}</option>}
          {botsForCompany.map(b => <option key={b.id} value={b.id}>{optLabel(b)}</option>)}
        </select></label>
      {options && form.knj_company_id && !botsForCompany.length && <p role="status" style={{margin: 0}}>{t.noBots}</p>}
      <label>{t.pickInstance}
        <select value={form.instance_id || ''} disabled={busy || optionsBusy || !cfg.configured}
          onChange={e => pickInstance(e.target.value)}
          style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}>
          <option value="">{optionsBusy ? t.loadingOptions : t.choose}</option>
          {form.instance_id && !instancesForBot.some(i => String(i.id) === String(form.instance_id)) &&
            <option value={form.instance_id}>#{form.instance_id} · {t.notInList}</option>}
          {instancesForBot.map(i => <option key={i.id} value={i.id}>{optLabel(i)}</option>)}
        </select></label>
      {options && form.bot_id && !instancesForBot.length && <p role="status" style={{margin: 0}}>{t.noInstances}</p>}
      <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
        <button type="button" disabled={busy || optionsBusy || !cfg.configured}
          style={{minHeight: 52, padding: '0 18px'}}
          onClick={() => loadOptions(true)}>{optionsBusy ? t.loadingOptions : t.refreshOptions}</button>
        <button type="button" disabled={busy}
          style={{minHeight: 52, padding: '0 18px'}}
          onClick={() => setManual(m => !m)}>{manual ? t.hideManual : t.manualIds}</button>
      </div>
      {manual && <div style={{display: 'grid', gap: 8}}>
        <label>{t.companyId}<input value={form.knj_company_id} onChange={e => setForm({...form, knj_company_id: e.target.value})} inputMode="numeric" style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}/></label>
        <label>{t.botId}<input value={form.bot_id} onChange={e => setForm({...form, bot_id: e.target.value})} inputMode="numeric" style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}/></label>
        <label>{t.instanceId}<input value={form.instance_id} onChange={e => setForm({...form, instance_id: e.target.value})} inputMode="numeric" style={{minHeight: 52, fontSize: 16, width: '100%', boxSizing: 'border-box'}}/></label>
      </div>}
      <label>{t.commercialPhone}<input value={form.commercial_phone} onChange={e => setForm({...form, commercial_phone: e.target.value})} inputMode="tel" placeholder="59894920949"/></label>
      <label>{t.token}<input type="password" autoComplete="new-password" value={form.api_token} onChange={e => setForm({...form, api_token: e.target.value})}/></label>
      <p role="status" style={{margin: 0}}>{t.globalKeyHint}</p>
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
        <button type="button" disabled={busy || !cfg.messaging} onClick={registerWebhook}>{t.registerWebhook}</button>
        <button type="button" disabled={busy || !cfg.messaging} onClick={checkWebhook}>{t.checkWebhook}</button>
        <button type="button" disabled={busy || !cfg.webhook_configured} onClick={deleteWebhook}>{t.deleteWebhook}</button>
      </div>
      {webhookRemote !== undefined && <p>{t.webhookRemote}: {webhookRemote ? (webhookRemote.url || '') + ' · ' + (webhookRemote.enabled === false ? t.no : t.yes) : t.webhookNone}</p>}
    </div>
    {qr && <div><img src={qr} alt="WhatsApp QR" style={{maxWidth: 240, width: '100%'}}/><p>{t.qrHint}</p></div>}
  </div>;
}
