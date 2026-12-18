import { createKnjproClient } from './knjpro.js';

// Single-tenant pilot. Disabled unless explicitly configured.
// Never expose the upstream token or accept arbitrary tenant/instance IDs.
export function registerKnjproAdmin(app, auth) {
  const root = '/api/knjpro';
  function guard(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (req.user?.role !== 'owner' || req.user?.support_mode) return res.status(403).json({error:'Forbidden'});
    if (process.env.KNJPRO_ENABLED !== 'true' ||
        !process.env.KNJPRO_CRM_COMPANY_ID ||
        String(req.user.company_id) !== process.env.KNJPRO_CRM_COMPANY_ID) {
      return res.status(404).json({error:'KNJ not enabled'});
    }
    next();
  }
  const route = (method, path, handler) => app[method](root + path, auth, guard, async (req,res) => {
    try {
      const client = createKnjproClient({token:process.env.KNJPRO_API_TOKEN});
      const instance = process.env.KNJPRO_INSTANCE_ID;
      if (!/^[1-9][0-9]{0,17}$/.test(instance || '')) return res.status(503).json({error:'KNJ instance not configured'});
      await handler(client, instance, req, res);
    } catch (err) {
      res.status(err.status === 429 ? 429 : 502).json({error:'KNJ request failed'});
    }
  });
  route('get','/status',async (client,instance,req,res)=>res.json(await client.instance(instance)));
  route('get','/qr',async (client,instance,req,res)=>res.type('png').send(Buffer.from(await client.qr(instance, 'png'))));
  route('get','/settings',async (client,instance,req,res)=>{
    const bot = process.env.KNJPRO_BOT_ID;
    if (!/^[1-9][0-9]{0,17}$/.test(bot || '')) return res.status(503).json({error:'KNJ bot not configured'});
    res.json(await client.settings(bot));
  });
  // Mutating operations intentionally excluded from this pilot until
  // tenant ownership, CSRF protections and upstream behavior are verified.
}
