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
  **🤖 IA KNJ**, distintos del humano (nombre del agente), campañas (📣) y
  recordatorios (⏰). Idempotente por `message.id`: un eco nunca duplica un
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

## Contrato requerido del lado knj-bot-cloud

El CRM ya implementa su lado; para paridad total KNJ debe exponer:

1. **Pausa IA por conversación** (hoy no existe; es el único endpoint
   faltante para el takeover):
   - `PATCH /api/v1/admin/instances/{instance_id}/conversations/{phone}/ai`
     con `{ "ai_enabled": false, "paused_until": null }` para pausar
     (`paused_until` ISO opcional para pausa temporal) y
     `{ "ai_enabled": true }` para reactivar. `phone` en dígitos E.164 sin
     `+`. Respuesta `200 {data:{phone, ai_enabled, paused_until}}`.
   - `GET` en la misma ruta devuelve ese estado.
   - Semántica obligatoria: mientras está pausado, KNJ **no** genera
     respuestas IA ni follow-ups para ese teléfono. La comprobación debe
     hacerse **al momento de despachar** cada respuesta (cancelando lo ya
     encolado/en generación para ese contacto), para que pausar y responder
     como humano nunca produzca doble respuesta. Los envíos por API
     (`POST .../messages`) siguen funcionando pausado o no.
   - Mientras el endpoint no exista (404/501), el CRM guarda la pausa
     deseada con `remote_applied=false`, la muestra como "pendiente en
     KNJ" y el humano igual puede responder; al desplegarse el endpoint,
     el próximo toggle o respuesta humana la aplica.
2. **Webhook saliente del bot** `message.sent`: emitirlo por cada mensaje
   generado por la IA (respuestas y follow-ups automáticos), **no** por
   envíos originados en la API del CRM (esos ya quedan guardados; basta
   `message.status`). Payload firmado igual que los demás eventos:
   ```json
   {
     "event": "message.sent",
     "instance_id": 123,
     "company_id": 7,
     "message": {
       "id": 901,
       "contact": {"phone": "59894920949", "push_name": "María"},
       "direction": "outbound",
       "from_me": true,
       "origin": "ai",
       "type": "text",
       "body": "¡Hola! ¿En qué te ayudo?",
       "status": "sent",
       "created_at": "2026-12-18T22:00:00Z"
     }
   }
   ```
   `origin`: `ai` | `followup` | `human` | `campaign` | `reminder`.
   Para multimedia: `type` `image|video|audio|document`, `media_url`
   HTTPS accesible (firmada si es privada), `filename`, `mimetype` y
   `caption`/`body` opcional. El `id` debe ser el mismo que devuelve
   `POST .../messages` y el que trae `message.status`.
3. **Identidad en webhook e historial**: `message.received` y las filas de
   `GET .../conversations` / `.../conversations/{phone}/messages` deben
   traer siempre el teléfono real del contacto en dígitos
   (`contact.phone`) y su nombre de WhatsApp (`contact.push_name` o
   `pushName`), además de `direction`/`from_me`, `origin`, `type`,
   `body`/`caption`, `media_url` y `created_at` por mensaje. Sin teléfono
   real (solo LID) el CRM no puede crear el contacto ni responder: el LID
   nunca se guarda como número.
4. **Envío multimedia por API**: `POST .../instances/{id}/messages` debe
   aceptar `type: "video"` además de `text|image|document|audio`, con
   `media_url` HTTPS que KNJ descarga, `caption`, `filename` y `mimetype`.
5. **Estado de instancia**: `GET .../instances/{id}` debería incluir el
   número propio (`phone`) y un estado claro
   (`connected|qr|disconnected|stopped|starting`) para validar el cambio
   de proveedor y los recordatorios internos sin cargar el número a mano.
6. **Settings**: `PATCH /bots/{id}/settings` debe **fusionar**
   `conversation_settings` por clave (no reemplazar el objeto entero), para
   que alternar `followupEnabled` no borre el resto de la configuración.
