// Sync CRM active areas -> KNJ bot (conversation_settings.routing_areas
// + routing_agents, knj-bot-cloud contract PR #46).
//
// The valid list is ONLY the areas the user created and left active in
// Configurar áreas for that CRM company (Barão and Zarko never mix):
// each entry is {area, agent_name, agent_id} with the real responsible.
// Deactivating/deleting an area removes it from the next sync, so the
// bot stops transferring to it; an area the bot invents (cosméticos)
// is never added here and is rejected by agent-area routing in the CRM.
//
// Called when Configurar áreas is saved and when the KNJ config/settings
// are saved, so the bot directory always mirrors the CRM. Never throws
// for a company without KNJ configured: it reports a visible status
// instead, and a sync failure never undoes the CRM save that asked.
import {readRoutingDirectory} from './agent-areas.js';
import {createKnjproClient} from './knjpro.js';
import {knjproCompanyConfig} from './knjpro-messaging.js';

const NUM = /^[1-9][0-9]{0,17}$/;

// deps are injectable for tests: {companyConfig, createClient,
// routingAgents, cfg, token, botId}. With cfg/token/botId given (KNJ
// config save, before the saved row is re-read) those win.
export async function syncRoutingAgentsToKnj(companyId, queryFn, deps = {}) {
  try {
    const directory = deps.routingDirectory ||
      (deps.routingAgents || deps.routingAreas
        ? {routing_areas: deps.routingAreas ||
             deps.routingAgents.map(r => r.area),
           routing_agents: deps.routingAgents || []}
        : await readRoutingDirectory(companyId, queryFn));
    const routingAreas = directory.routing_areas;
    const routingAgents = directory.routing_agents;
    const cfg = deps.cfg ||
      await (deps.companyConfig || knjproCompanyConfig)(companyId)
        .catch(() => null);
    const token = deps.token || cfg?.token || null;
    const botId = deps.botId || cfg?.bot_id || null;
    const enabled = deps.enabled !== undefined ? deps.enabled : cfg?.enabled;
    if (!enabled || !token || !NUM.test(String(botId || ''))) {
      return {status: 'not_configured', routing_areas: routingAreas,
        routing_agents: routingAgents, areas: routingAreas};
    }
    const client = (deps.createClient || createKnjproClient)({token});
    await client.updateSettings(String(botId), {
      conversation_settings: {routing_areas: routingAreas,
        routing_agents: routingAgents}});
    return {status: 'synced', routing_areas: routingAreas,
      routing_agents: routingAgents, areas: routingAreas};
  } catch (error) {
    return {status: 'error',
      error: error?.code || error?.message || 'knj_routing_sync_failed'};
  }
}
