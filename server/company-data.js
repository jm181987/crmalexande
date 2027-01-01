// Exportación y baja de la empresa cliente (puntos 5 y 8 de privacidad).
// Solo el owner de la propia empresa (nunca modo soporte) puede exportar
// sus datos o registrar la solicitud de baja. Sin hashes ni credenciales.
const TABLES = [
  ['users', 'SELECT id,company_id,name,email,role,is_active,created_at FROM public.users WHERE company_id=$1 ORDER BY created_at'],
  ['contacts', 'SELECT * FROM public.contacts WHERE company_id=$1 ORDER BY created_at'],
  ['conversations', 'SELECT * FROM public.conversations WHERE company_id=$1 ORDER BY created_at'],
  ['messages', 'SELECT m.* FROM public.messages m JOIN public.conversations v ON v.id=m.conversation_id WHERE v.company_id=$1 ORDER BY m.created_at'],
  ['opportunities', 'SELECT * FROM public.opportunities WHERE company_id=$1 ORDER BY created_at'],
  ['appointments', 'SELECT * FROM public.appointments WHERE company_id=$1 ORDER BY created_at'],
  ['tasks', 'SELECT * FROM public.tasks WHERE company_id=$1 ORDER BY created_at'],
];
const SECRET_KEYS = /password|secret|token|api[_-]?key|credential/i;
export const stripSecrets = row => Object.fromEntries(
  Object.entries(row || {}).filter(([k]) => !SECRET_KEYS.test(k)));

export async function buildCompanyExport(companyId, queryFn) {
  const company = await queryFn('SELECT id,name,created_at FROM public.companies WHERE id=$1', [companyId]);
  if (!company.rowCount) return null;
  const data = {exported_at: new Date().toISOString(), company: company.rows[0]};
  for (const [name, sql] of TABLES) {
    try {
      const r = await queryFn(sql, [companyId]);
      data[name] = r.rows.map(stripSecrets);
    } catch (e) {
      if (e?.code !== '42P01' && e?.code !== '42703') throw e;
      data[name] = [];
    }
  }
  return data;
}

export function registerCompanyData(app, {auth, owner, query, asyncRoute, notify}) {
  const ownCompanyOnly = (req, res, next) => req.user.support_mode
    ? res.status(403).json({error: 'La exportación y la baja solo las hace el owner de la empresa, no el modo soporte'})
    : next();
  app.get('/api/company/export', auth, owner, ownCompanyOnly, asyncRoute(async (req, res) => {
    const data = await buildCompanyExport(req.user.company_id, query);
    if (!data) return res.sendStatus(404);
    res.set('Content-Disposition', 'attachment; filename="zarko-crm-export.json"');
    res.set('Cache-Control', 'private, no-store');
    res.json(data);
  }));
  app.post('/api/company/cancellation-request', auth, owner, ownCompanyOnly, asyncRoute(async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : '';
    console.info('Company cancellation requested', {company: req.user.company_id, actor: req.user.id});
    if (notify) void notify(req.user.company_id, 'security_access',
      'Solicitud de baja registrada por el owner de la empresa.' + (reason ? ' Motivo: ' + reason : ''));
    res.status(202).json({ok: true, status: 'cancellation_requested',
      note: 'Solicitud registrada. Se confirma por el mismo canal de contratación; exportá tus datos antes de que se concrete la baja.'});
  }));
}
