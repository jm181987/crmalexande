# WhatsApp oficial (API de Meta) desde Zarko

Configuración del canal oficial de WhatsApp **desde el CRM**, sin entrar
al panel de KNJ. Vive en **Configuración → Integraciones**, debajo del
panel KNJ, y la ve **solo el owner** de la empresa (manager/agente: el
panel no se renderiza y la API responde 403, mismo patrón que Conexión
KNJ; el modo soporte solo pasa para un admin global verificado y queda
auditado).

## Flujo (4 pasos, a todo el ancho)

1. **En Meta**: enlaces directos a la app `2494650774402155`
   («Configuración de la API» de WhatsApp) y qué copiar: token de acceso
   e ID del número.
2. **Pegá acá**: caja «pegá todo junto» **o** token + ID del número.
   WABA ID y app secret quedan como opcionales plegados.
3. **Copiá esto en Meta**: URL de webhook y token de verificación que
   entrega KNJ, con botón Copiar **verificado** («Copiado ✓» solo tras
   leer el portapapeles; si no se puede verificar, el texto queda
   seleccionado para Ctrl+C) y enlace a la configuración de WhatsApp
   en Meta.
4. **Conectar y probar** en un toque: KNJ prueba con Meta y guarda.
   Después, «Probar conexión» re-prueba, y desconectar vuelve a
   Baileys QR con confirmación en el panel.

Arriba, tarjetas tocables **Baileys QR / API oficial de Meta** y el
estado honesto al abrir: proveedor actual, número/nombre verificado si
está conectado, última prueba y último error. Textos es/pt (y en)
según el idioma del CRM.

## Cómo viaja la credencial

- Zarko reusa la credencial KNJ que la empresa ya guardó para enviar
  mensajes (`crm_knjpro_settings`: token cifrado + `instance_id`),
  servidor a servidor contra
  `{KNJ}/api/v1/admin/instances/{id}/whatsapp-channel[/official|/test|/disconnect]`.
- El token de Meta va del formulario al servidor Zarko y de ahí a KNJ:
  **nunca se guarda en Zarko, nunca se loguea y nunca vuelve al
  navegador** (la respuesta se filtra por whitelist de campos y el
  panel limpia el campo al terminar el intento).
- Conectar/desconectar queda auditado (quién, cuándo, empresa/bot,
  proveedor) sin ningún token.

## Estados claros, sin errores genéricos

- Sin credencial/instancia KNJ, empresa deshabilitada o
  `KNJPRO_ENABLED` apagado: el panel dice exactamente qué falta y dónde
  cargarlo (panel KNJ de arriba).
- KNJ no responde: estado «sin conexión con KNJ» con reintento.
- Meta/KNJ rechaza los datos: mensaje simple es/pt con el paso donde
  corregir.

## Pendiente

Prueba viva con un número real de Meta configurado desde Zarko (el
canal oficial de KNJ se implementa en paralelo en knj-bot-cloud).
