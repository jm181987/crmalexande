# Reactivación global de la IA

Regla para todas las empresas (Barão, Zarko CRM, …) y cualquier IA que
atienda: KNJ BOT CLOUD, BuilderBot/Sistema IA 2 o Plataforma/Evolution.

## 1. Manual

Cuando un agente reactiva la IA («Reactivar IA» en el chat, o el toggle
de pausa del proveedor), la IA vuelve a atender y puede transferir el
chat a otra área o a la misma si el mensaje pendiente del cliente lo
necesita:

- Solo áreas **activas creadas por el usuario en Configurar áreas de esa
  empresa** (regla #199: un área inventada/inactiva, ej. «cosméticos» en
  Barão, se rechaza con motivo visible, nunca se crea ni se asigna).
- Solo con confianza **≥65%**; si ninguna área llega, queda el
  responsable actual o la cola general con el motivo.
- Al transferir, el cliente recibe el aviso con **nombre del agente +
  área** («Te derivo con Ana, de Bazar, que continúa tu atención.») y el
  nuevo responsable recibe el **modal global** de asignación (#188).
- Reactivar limpia la asignación manual: el agente terminó la atención
  humana a propósito, la IA puede volver a rutear.

## 2. Automática (10 minutos sin respuesta)

Si el cliente lleva **>10 min** esperando respuesta en atención humana
pausada o en cola general, la IA se reactiva sola y atiende; después
puede transferir igual que en el caso manual.

- «Sin respuesta» = último mensaje del cliente sin respuesta humana/IA
  posterior. Una respuesta humana (o de la IA) **reinicia el reloj**:
  solo un mensaje nuevo del cliente abre otra ventana de 10 min.
- No reactiva si el cliente no espera, si la conversación está cerrada,
  ni si la IA ya atiende con responsable (no es pausa ni cola).
- Aviso visible en el chat (mensaje interno, solo equipo):
  «🤖 IA reactivada automática por 10 min sin respuesta» o
  «🤖 IA reactivada por agente …», con responsable/área resultante.
  El owner/admin ve responsable y área como siempre; la visibilidad no
  cambia (solo el asignado ve su chat, owner/admin global todos).
- Un aviso por mensaje pendiente: el job no repite reactivaciones.

## Cómo atiende el mensaje pendiente

Ningún proveedor expone al CRM «generar respuesta a un mensaje ya
recibido» (KNJ: `PATCH …/conversations/{phone}/ai {ai_enabled}`;
BuilderBot: sacar de blacklist; Evolution es solo transporte). Al
reactivar, el CRM:

1. Despausa todas las IA del teléfono (KNJ + BuilderBot, local y remoto).
2. Reclasifica/rutea el mensaje pendiente al instante (transferencia,
   modal y aviso nombre+área si corresponde).
3. Deja la IA activa: responde el próximo mensaje del cliente, o el
   pendiente si el proveedor responde al despausar (ese webhook rutea y
   deriva por el camino habitual).

Nunca se fabrica un mensaje del cliente ni una respuesta en nombre de
la IA. Para pendientes automáticos de más de 24 h se rutea y se avisa
al equipo/modal, pero no se manda el aviso de derivación al cliente
(evitar spam por chats viejos).

## Job y rendimiento

- Sweep server-side cada 60 s (proceso Node persistente/Coolify, no
  Vercel): una consulta acotada de candidatos (máx. 25, más viejos
  primero), procesamiento secuencial por chat dentro de su empresa.
- Sin polling nuevo en el frontend: los polls existentes (#190,
  incrementales, pausa con pestaña oculta) muestran el aviso interno,
  la etiqueta de IA y el modal de asignación.
- Opt-out: `CRM_AI_REACTIVATION_ENABLED=false`.
- SQL opcional recomendado (idempotente, base CRM Zarko):
  `scripts/ai-reactivation.sql` — índice parcial + función candidata
  `SECURITY DEFINER` para que RLS no oculte empresas al worker. Sin ese
  SQL el sweep usa la consulta directa equivalente.
