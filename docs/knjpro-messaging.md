# KNJ BOT CLOUD como proveedor de mensajería (opcional)

KNJ es un proveedor adicional de WhatsApp, **desactivado por defecto**.
Evolution sigue siendo el proveedor predeterminado y BuilderBot no cambia.
Nada se envía por KNJ hasta completar todos los pasos de habilitación.

## Variables de entorno

```env
KNJPRO_ENABLED=true
KNJPRO_ENCRYPTION_KEY=<clave larga, mín. 32 caracteres>
```

- `KNJPRO_ENABLED` — interruptor global. Sin `true`, las rutas `/api/knjpro/*`
  responden 404, el webhook entrante responde 404 y KNJ no puede elegirse
  como proveedor.
- `KNJPRO_ENCRYPTION_KEY` — cifra en reposo (AES-256-GCM) el token de API y
  el secreto del webhook de cada empresa. No cambiarla después de guardar
  credenciales: dejarían de poder descifrarse.

Piloto por entorno (una sola empresa, sin fila en base de datos):
`KNJPRO_CRM_COMPANY_ID`, `KNJPRO_COMPANY_ID`, `KNJPRO_BOT_ID`,
`KNJPRO_INSTANCE_ID`, `KNJPRO_API_TOKEN`, `KNJPRO_WEBHOOK_URL`,
`KNJPRO_WEBHOOK_SECRET`.

## Pasos para habilitar (por empresa)

1. Aplicar el SQL manualmente (idempotente, nunca automático):
   `scripts/knjpro.sql` y luego `scripts/knjpro-messaging.sql`.
   El segundo agrega `webhook_url`/`webhook_secret_encrypted`, permite
   `provider='knjpro'` y agrega `messages.delivery_status`.
2. Definir `KNJPRO_ENABLED=true` y `KNJPRO_ENCRYPTION_KEY` y redesplegar.
3. En el panel KNJ (Integraciones, solo owner): cargar ID de empresa KNJ,
   ID de bot, ID de instancia y token, marcar *Habilitar KNJ* y guardar.
   Con eso la mensajería queda "lista para enviar".
4. En la sección *Mensajería* del mismo panel: confirmar la URL del webhook
   (`https://<dominio-del-crm>/api/webhooks/knjpro`), escribir un secreto
   (mín. 16 caracteres) y **Registrar webhook en KNJ**. El secreto se guarda
   cifrado y se registra en la instancia KNJ con eventos
   `message.received` y `message.status`; nunca se vuelve a mostrar.
5. En *Proveedor principal de WhatsApp* elegir **KNJ BOT CLOUD** y guardar.
   La opción solo se habilita con la configuración completa
   (habilitado + instancia + token) y se valida la instancia contra la API.

## Flujo

- **Envío**: Conversaciones (`POST /api/conversations/:id/knjpro-send`),
  campañas de WhatsApp preparadas con KNJ como proveedor (quedan marcadas
  `instance_name='knjpro'`) y recordatorios de citas a clientes usan
  `POST https://bots.knjpro.site/api/v1/admin/instances/{id}/messages`.
  El mensaje saliente se guarda con `external_id='knjpro:{instancia}:{id}'`.
  Se respeta el opt-out de WhatsApp igual que con BuilderBot.
- **Recepción**: KNJ llama `POST /api/webhooks/knjpro` con header
  `X-KNJ-Signature: sha256=<HMAC_SHA256(secreto, cuerpo crudo)>`.
  Sin firma válida responde 401 y no guarda nada. Con firma válida resuelve
  la empresa por `instance_id`, crea contacto/conversación si faltan y guarda
  el mensaje entrante (idempotente por `message.id` vía el índice único de
  `external_id`). `message.status` actualiza `messages.delivery_status`.

## Limitaciones

- Desde Conversaciones/campañas/recordatorios se envía texto; el cliente
  (`server/knjpro.js`) ya soporta imagen/documento/audio por `media_url`,
  pero la UI de adjuntos sigue siendo de Evolution.
- Los recordatorios internos (al número comercial propio) siguen por
  Evolution: la API KNJ no expone el número propio de la instancia.
- La recepción de multimedia depende de que el webhook incluya `media_url`;
  si no, el mensaje se guarda como marcador `[WhatsApp <tipo>]`.
