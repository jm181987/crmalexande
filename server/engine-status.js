// Estado de los motores opt-in que se encienden por variables de entorno
// (Coolify). Solo booleanos: nunca se exponen valores de env. La UI usa
// esto para avisar cuando una configuración se guarda pero el motor que
// la ejecuta está apagado, en vez de fallar en silencio.

export function automationEngineStatus(env = process.env) {
  const enabled = env.CRM_AUTOMATIONS_ENABLED === 'true';
  const schedulerEnabled = env.CRM_AUTOMATIONS_SCHEDULER === 'true';
  const minutes = Number(env.CRM_AUTOMATIONS_INTERVAL_MINUTES || 15);
  const intervalValid = Number.isInteger(minutes) && minutes >= 5 &&
    minutes <= 1440;
  return {
    enabled,
    scheduler_enabled: schedulerEnabled,
    interval_minutes: intervalValid ? minutes : null,
    // El scheduler interno solo corre con ambas variables y un intervalo
    // válido; sin eso las reglas se guardan pero nunca se ejecutan solas.
    running: enabled && schedulerEnabled && intervalValid
  };
}

export function appointmentRemindersEngineStatus(env = process.env) {
  const enabled = env.CRM_APPOINTMENT_REMINDERS_ENABLED === 'true';
  return {enabled, running: enabled};
}
