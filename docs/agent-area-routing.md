# Áreas por agente y asignación automática

Cada usuario con rol **agente** representa un **área** (Ventas, Soporte,
Cobranzas, o las que defina cada empresa). Cuando entra un mensaje, el CRM
clasifica la conversación y la asigna al agente correcto de esa área, que
queda identificado con badge **agente + área** en la lista y en el hilo.
Los demás agentes ven que la conversación ya tiene dueño (los agentes solo
ven sus conversaciones asignadas, como hasta ahora).

## Activación

1. Correr `scripts/agent-area-routing.sql` en la **base del CRM Zarko**
   (la misma donde corrieron `knjpro.sql` / `knjpro-parity.sql`).
   Es idempotente. Hasta correrlo, la función es un no-op: la asignación
   manual y el round robin siguen funcionando igual.
2. En **Conversaciones → Configurar áreas** (owner/manager): activar la
   asignación automática, ajustar palabras clave por área y cargar el área
   principal (y secundarias opcionales) de cada agente. También se puede
   cargar el área al crear/editar un usuario en **Usuarios**.
3. Vienen reglas sugeridas para Ventas / Soporte / Cobranzas en es/pt/en;
   se guardan recién cuando el admin guarda el panel.

## Cómo decide

- Clasifica con las **palabras clave por área** de la empresa sobre los
  últimos mensajes entrantes (sin acentos, frases pesan más).
- **Solo áreas activas creadas por el usuario en esa empresa** son
  destino válido de transferencia/asignación (Barão y Zarko no mezclan
  listas). Ningún bot/IA (KNJ, BuilderBot, Evolution) crea áreas: si
  nombra una no registrada o inactiva (ej. «cosméticos» en Barão), el
  CRM la rechaza/ignora, registra el motivo visible
  «área no registrada/inactiva: cosméticos», reevalúa contra las áreas
  válidas y, si ninguna llega a 65%, deja el chat en cola general con
  ese motivo. Bazar/Electrónicos solo asignan si están creadas y
  activas. Al guardar **Configurar áreas** y al guardar la
  **configuración/settings KNJ**, las áreas activas con su responsable
  se sincronizan al bot (`conversation_settings.routing_areas` +
  `routing_agents`). Las áreas de Barão son las creadas en Zarko (el
  CRM) para la empresa Barão: esas, y no las de la empresa Zarko CRM,
  son las que recibe el bot KNJ de Barão;
  desactivar o borrar un área la saca del bot en esa sincronización.
- Si el bot KNJ manda señal de routing en el webhook
  (`routing: {area, confidence}`, o `area`/`department`/`intent`), se
  combina con las palabras clave solo si el área es válida (activa y
  creada en esa empresa).
- Solo asigna si la coincidencia es **65% o más** (`>= 0.65`, fijo en
  todas las rutas: vivo, señal del bot, importado y reclasificación). Entre agentes del área: primero área principal, después
  secundaria; gana el de menos conversaciones abiertas.
- Queda registrado el motivo (área, palabras detectadas, confianza) en la
  conversación y en `crm_assignment_events`; el agente asignado recibe el
  aviso de mensaje nuevo con su nombre y área.

## Cuándo clasifica

- **Mensaje nuevo en vivo** (KNJ por webhook automático, Evolution,
  BuilderBot, WhatsApp): clasifica al entrar y asigna el responsable.
- **Historial importado de KNJ** (al guardar la configuración de una
  empresa nueva o con «Sincronizar historial KNJ»): cada conversación
  importada se clasifica una sola vez, en lote, por su último mensaje
  entrante y el contexto reciente. Reimportar no cambia el responsable
  si el área sigue siendo la misma.
- **Reclasificación**: si un mensaje nuevo aclara otra área con confianza
  suficiente, la conversación pasa al agente de esa área, aunque ya
  tenga responsable. Un producto específico gana sobre Ventas genérico
  («quiero comprar una tv» → Electrónicos ≥65%, no ~54% por ambigüedad
  con «comprar»), y las áreas cargadas solo en agentes rutean por sus
  productos derivados (Electrónicos: tv/televisor; Bazar: olla/vasos),
  no solo por el nombre. El último mensaje con tema nuevo manda: no se
  arrastra el área anterior reclasificando los últimos 5 entrantes. Un
  mensaje vago («gracias») o genérico («¿precio?») no mueve el
  responsable. Los webhooks duplicados re-rutean igual en KNJ,
  BuilderBot y Evolution.
- **Pedido explícito del cliente** (es/pt): «transferime a Bazar»,
  «me transfiram para o bazar» asigna esa área si está creada y activa
  en la empresa. «Quiero hablar con una persona» (o señal
  `routing.human` del bot) asigna un humano —el responsable actual o el
  disponible— y pausa la IA/atención humana. Una señal del bot <65% no
  pisa palabras clave confiables. «Te derivo con Ana, de Bazar» se lee
  como Bazar (área registrada), no como área inválida «Ana».

## Si no sabe

- Sin confianza suficiente: **cola general** (sin responsable). Nunca
  asigna al azar. Si el round robin ya había elegido a alguien, esa
  elección automática se deshace y queda en cola general.
- Área clara pero sin agente activo con esa área cargada: queda en
  **cola del área** (ej. «Cola Electrónicos · 92% · sin agente en el
  área»), con confianza y motivo guardados. Al activar la asignación o
  cargar el agente y guardar áreas, los chats en cola se reasignan solos.
- Si la asignación automática está desactivada, el cálculo igual queda
  registrado con área, confianza y motivo «asignación automática
  desactivada»; no se pierde en silencio.
- **La asignación manual frena solo el ruteo débil/genérico**: un
  pedido explícito del cliente o un producto claro de otra área activa
  reasigna aunque haya responsable manual (motivo visible en la
  conversación); un ruteo débil/genérico no la pisa y el motivo queda
  registrado («Asignación manual se mantiene: …»). Desasignar a mano la
  devuelve a la cola general y el bot puede volver a clasificarla.

## Visibilidad

Una vez asignado, **solo el responsable ve ese chat**: lista, hilo,
búsqueda, notificaciones y API filtran por `assignee_id` para agentes, y
un agente no puede abrir ni operar el chat de otro responsable. El
**owner ve todos** los chats con badge **responsable · área**, y el
**admin global en modo soporte** ve todos como owner. La **cola general**
(sin responsable) la ven owner/admin (y manager, como hasta ahora), no
los agentes.

## Aislamiento

Todo está filtrado por `company_id`: reglas, agentes y áreas son de cada
empresa; un admin no puede cargar áreas a usuarios de otra empresa ni a
owners/managers por este endpoint. No agrega polling nuevo: el badge viaja
en la lista incremental existente de Conversaciones.

- Si la señal/pedido nombra un sector que la empresa no tiene creado y
  activo (ej. «cosméticos» en Barão), el área **no** se crea, no se
  nombra al cliente ni se asigna: queda en cola general con el motivo
  visible «área no registrada/inactiva: cosméticos». Las áreas válidas
  son las reglas activas más las cargadas en agentes activos de esa
  empresa; una regla inactiva excluye el área aunque un agente la tenga
  cargada. Al reasignar, el nuevo responsable recibe el modal de
  asignación y el bot lo nombra con su área («Te derivo con Ana, de
  Bazar…»); solo el asignado (y owner/admin) ve el chat.
- Texto saliente del bot/IA: antes de enviar, el CRM valida toda
  derivación («te derivo/paso/transfiero a X», «va a pasar al área X»,
  «sector de X», «X se encargará…», es/pt/en) contra las áreas activas
  creadas por el usuario en esa empresa (`validateOutboundAreaTransfer`
  / `guardOutboundBotText` en `server/agent-areas.js`). Si X no existe
  o está inactiva (ej. Cosméticos en Barão), la derivación se sanitiza
  del texto o se bloquea el envío si no queda nada más; nunca se
  nombra ese área como destino, no se crea, no se asigna y no hay
  modal falso: el chat queda en cola general con el motivo interno
  «área no registrada/inactiva: X · cola general» (una asignación
  manual previa se mantiene, con el motivo registrado). El aviso de
  derivación que nombra agente+área solo sale con área válida y
  responsable real asignado; si el bot nombró un área inválida y el
  ruteo asignó un área válida ≥65%, el aviso corrige nombrando al
  responsable real de esa área. Mencionar la categoría de producto
  («tenemos cosméticos en oferta») no es una derivación y no se toca.
  Con Cosméticos creada y activa en la empresa, deriva normalmente;
  Bazar/Electrónicos siguen igual. Nota de arquitectura: la respuesta
  que el proveedor (KNJ/BuilderBot/Evolution) ya envió llega al CRM
  por webhook después del envío; el CRM no la repite ni la confirma,
  y todo texto que el CRM mismo envía (aviso de derivación en los tres
  canales, borradores IA) pasa por esta validación antes de salir.
