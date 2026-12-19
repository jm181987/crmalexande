# KNJ BOT CLOUD como proveedor de mensajería (paridad completa)

KNJ es un proveedor adicional de WhatsApp, **desactivado por defecto**.
Evolution/Plataforma y BuilderBot/Sistema IA 2 no cambian: todo el código
KNJ vive en módulos propios o en ramas condicionadas a `provider='knjpro'`.
Nada se envía por KNJ hasta completar la habilitación.

## Variables de entorno

```env
KNJPRO_ENABLED=true
KNJPRO_ENCRYPTION_KEY=<clave larga, mín. 32 caracteres>
# Opcional: número comercial propio para recordatorios internos
KNJPRO_COMMERCIAL_PHONE=59894920949
# Opcional para multimedia saliente (URL pública HTTPS del CRM)
PUBLIC_APP_URL=https://crm.example.com
```

Piloto por entorno (una sola empresa, sin fila en base de datos):
`KNJPRO_CRM_COMPANY_ID`, `KNJPRO_COMPANY_ID`, `KNJPRO_BOT_ID`,
`KNJPRO_INSTANCE_ID`, `KNJPRO_API_TOKEN`, `KNJPRO_WEBHOOK_URL`,
`KNJPRO_WEBHOOK_SECRET`, `KNJPRO_COMMERCIAL_PHONE`.

## Pasos para habilitar (por empresa)

1. Aplicar el SQL manualmente (idempotente, nunca automático), en orden:
   `scripts/knjpro.sql`, `scripts/knjpro-messaging.sql` y
   `scripts/knjpro-parity.sql`. El último agrega el estado de pausa IA por
   conversación (`crm_knjpro_contact_ai`), el número comercial
   (`crm_knjpro_settings.commercial_phone`), el origen del mensaje
   (`messages.knjpro_origin`) y un índice de contactos por dígitos del
   teléfono. El código degrada sin romper si todavía no se aplicó.
2. Definir `KNJPRO_ENABLED=true` y `KNJPRO_ENCRYPTION_KEY` y redesplegar.
3. En el panel KNJ (Integraciones, solo owner): cargar ID de empresa KNJ,
   ID de bot, token y número comercial; detectar la instancia; marcar
   *Habilitar KNJ* y guardar. Consultar estado y escanear el QR si hace
   falta (start/stop/restart/relink están en el mismo panel).
4. En *Mensajería*: confirmar la URL del webhook
   (`https://<dominio-del-crm>/api/webhooks/knjpro`), escribir un secreto
   (mín. 16 caracteres) y **Registrar webhook en KNJ** con eventos
   `message.received`, `message.sent` y `message.status`. Si la versión de
   KNJ todavía rechaza `message.sent`, el CRM registra los otros dos y lo
   avisa; las respuestas del bot llegan igual por sincronización de
   historial hasta actualizar KNJ.
5. En *Proveedor principal de WhatsApp* elegir **KNJ BOT CLOUD** y guardar.
   Se valida que la instancia exista y no esté desconectada/en QR.
6. Opcional: **Sincronizar historial KNJ** trae contactos, nombres,
   números y mensajes (incluidas respuestas del bot) ya existentes.

## Qué funciona con `provider='knjpro'`

- **Envío humano** desde Conversaciones: texto y multimedia (foto, video,
  audio/nota de voz, PDF) por la subida en chunks existente; el archivo se
  sirve a KNJ por URL pública firmada y queda en el hilo. También envío de
  fotos de inventario/stock y avisos de waitlist de inventario.
- **Pausa IA por conversación (takeover humano)**: botón Pausar/Reactivar
  IA en la conversación (también para el agente asignado). Además, cuando
  un humano responde desde Conversaciones (texto, multimedia o stock), el
  CRM pausa la IA de ese contacto **antes** de enviar, para que nunca haya
  doble respuesta IA+humano; la pausa queda visible y se reactiva con el
  mismo botón. Si KNJ no puede aplicar la pausa (error distinto de
  endpoint inexistente), el envío humano se bloquea con aviso en vez de
  arriesgar doble respuesta.
- **Pausa IA global y follow-ups**: en el panel KNJ, tras consultar
  ajustes, se puede pausar/reactivar la IA de todo el bot
  (`ai_enabled`) y activar/desactivar los seguimientos automáticos
  (`conversation_settings.followupEnabled`) vía `PATCH /bots/{id}/settings`.
- **Respuestas del bot visibles**: los salientes generados por la IA llegan
  por webhook `message.sent` (o por sincronización de historial al abrir la
  conversación / desde el panel) y se muestran en el hilo etiquetados
  **🤖 <empresa registrada> IA**, distintos del humano (nombre del agente). Idempotente por `message.id`: un eco nunca duplica un
  mensaje ya guardado, y si el eco llega antes que el insert del CRM, la
  fila se reclama para el humano que envió.
- **Recepción**: contacto/conversación/mensaje desde el webhook con firma
  HMAC; multimedia entrante con `media_url` se muestra inline;
  `message.status` actualiza el estado de entrega (✓✓ al entregar/leer) y
  si el mensaje no estaba guardado pero el payload trae identidad y cuerpo,
  se guarda primero.
- **Nombres y números**: se aceptan las variantes de campos que KNJ emite
  (`pushName`/`push_name`/`contact.name`, `from`/`phone`/`remoteJid`/
  `contact.phone`, JIDs `@s.whatsapp.net`, formatos `+598 94 920 949`,
  `00598…`). El teléfono se guarda normalizado en dígitos, deduplicando por
  variantes de formato y por el "9" móvil de Brasil/Argentina. El nombre
  del contacto se completa desde el pushName y se actualiza si estaba vacío
  o era el propio número; **nunca pisa un nombre editado manualmente**.
  Conversaciones nuevas se asignan por Round Robin si está activo, igual
  que con Evolution.
- **Campañas y seguimientos**: campañas WhatsApp (incluidas recurrentes) y
  follow-ups de presupuesto preparados con KNJ quedan
  `instance_name='knjpro'` y el worker los envía por KNJ respetando opt-in.
- **Recordatorios de agenda**: al cliente por KNJ; los internos al número
  comercial propio también por KNJ (número del panel, del entorno o del
  estado de la instancia). Si falta el número, el recordatorio falla con
  `knjpro_commercial_number_missing` visible en la auditoría, no en
  silencio.
- **Asignación, notas internas, etiquetas, pipeline/oportunidades y
  agenda** son del CRM y funcionan igual; al asignar una conversación KNJ
  a un agente, el contacto queda a su nombre si no tenía dueño, para que
  lo vea en contactos/pipeline. Las tareas de seguimiento sin respuesta
  cuentan también los salientes del bot.
- **QR/estado/acciones**: estado normalizado (conectado/QR/desconectado,
  número propio si KNJ lo expone), QR PNG bajo demanda y
  start/stop/restart/relink con confirmación.

## Contrato knj-bot-cloud (implementado, PR35)

El CRM está alineado a este contrato exacto:

1. **Pausa IA por conversación**:
   `PATCH /api/v1/admin/instances/{instance_id}/conversations/{phone}/ai`
   con `{ "ai_enabled": false, "paused_until": null }` (`paused_until` ISO
   opcional) y `GET` en la misma ruta. Mientras está pausado KNJ no genera
   respuestas IA ni follow-ups para ese teléfono. Además,
   `POST .../instances/{id}/messages` admite `pause_ai:true`: el CRM lo usa
   en todo envío humano desde Conversaciones (texto, multimedia, stock)
   para pausar atómicamente con el envío, sin ventana de doble respuesta.
   Campañas/recordatorios/waitlist no lo usan (la IA puede seguir).
2. **Webhooks firmados** `message.received` / `message.sent` /
   `message.status`, payload `message{id, contact, phone, jid, lid,
   contact_name, direction, body, type, media, origin, status,
   created_at}` con `origin` en `bot|human|contact|unknown`. Las
   respuestas del bot llegan por `message.sent` con `origin:"bot"` y se
   muestran como **🤖 <empresa registrada> IA**; idempotente por `message.id`.
3. **Identidad**: `phone` es el número real en dígitos o `null` si
   WhatsApp solo expone un LID sin resolver; en ese caso vienen `jid`/`lid`
   y el CRM guarda el mensaje bajo esa identidad LID (nunca usa los dígitos
   del LID como teléfono, no se puede responder hasta resolver) y lo fusiona
   con el contacto real cuando KNJ resuelve el número. `contact_name` es el
   pushName: completa/actualiza el nombre sin pisar ediciones manuales.
4. **Historial**: `GET .../conversations` incluye por conversación
   `origin`, `ai_enabled`, `manual` y `paused_until` (el CRM sincroniza el
   estado de pausa desde ahí) y los mensajes traen `origin` para etiquetar
   bot vs humano.
5. **Multimedia**: envío por API con `type` `text|image|document|audio|video`
   y `media_url` HTTPS; recepción con `media` (url/tipo/nombre) en el
   webhook/historial, mostrada inline en el hilo.
