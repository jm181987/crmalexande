// Read-only inventory API for KNJ BOT CLOUD (Fuentes de datos, REST source).
//
// GET /api/knj/inventory?q={q}
// Header: X-Api-Key: <KNJ_INVENTORY_API_KEY>
//
// The company is fixed by KNJ_INVENTORY_COMPANY_ID: the key can only ever
// read that company's available inventory, never another tenant's. Both
// env vars must be set (Vercel) or the endpoint answers 503 and leaks
// nothing. No JWT/session is involved; KNJ calls it server-to-server.
import {createHash,timingSafeEqual} from 'node:crypto';
import {query as dbQuery,tenantContext} from './db.js';

const MAX_ROWS=50;
const escapeLike=value=>value.replace(/[\\%_]/g,ch=>'\\'+ch);
const keyMatches=(provided,expected)=>{
 if(!provided||!expected)return false;
 // Hash both sides so timingSafeEqual always compares equal lengths.
 const a=createHash('sha256').update(String(provided)).digest();
 const b=createHash('sha256').update(String(expected)).digest();
 return timingSafeEqual(a,b);
};
const absoluteImage=(value,origin)=>{
 if(typeof value!=='string'||!value)return null;
 if(/^https:\/\//i.test(value))return value;
 if(value.startsWith('/'))return origin.replace(/\/+$/,'')+value;
 return null;
};

export function createKnjInventoryHandler({query=dbQuery,env=process.env,runWithTenant=null}={}){
 return async(req,res)=>{
  res.set('Cache-Control','no-store');
  const expectedKey=String(env.KNJ_INVENTORY_API_KEY||'');
  const companyId=String(env.KNJ_INVENTORY_COMPANY_ID||'').trim();
  if(expectedKey.length<16||!companyId){
   return res.status(503).json({error:'KNJ inventory API not configured',code:'KNJ_INVENTORY_NOT_CONFIGURED'});
  }
  if(!keyMatches(req.headers?.['x-api-key'],expectedKey)){
   return res.status(401).json({error:'Invalid API key',code:'KNJ_INVENTORY_UNAUTHORIZED'});
  }
  const q=String(req.query?.q||'').trim().slice(0,100);
  const requested=Number(req.query?.limit);
  const limit=Number.isFinite(requested)&&requested>0?Math.min(MAX_ROWS,Math.floor(requested)):MAX_ROWS;
  const origin=String(env.KNJ_INVENTORY_PUBLIC_ORIGIN||'https://www.grupozarko.com.br');
  const run=()=>query(
   `SELECT name,sku,price,currency,quantity,image_url
      FROM crm_inventory_items
     WHERE company_id=$1 AND status='available'
       AND ($2::text='' OR name ILIKE '%'||$2||'%' ESCAPE '\\' OR sku ILIKE '%'||$2||'%' ESCAPE '\\')
     ORDER BY updated_at DESC
     LIMIT $3`,
   [companyId,escapeLike(q),limit]);
  // Tenant context so RLS (app.company_id) sees the configured company,
  // exactly like an authenticated request for that tenant.
  const result=runWithTenant
   ?await runWithTenant(companyId,run)
   :await tenantContext.run({companyId},run);
  return res.json({data:result.rows.map(row=>({
   producto:row.name,
   sku:row.sku||null,
   precio:Number(row.price),
   stock:Number(row.quantity),
   moneda:row.currency||null,
   imagen:absoluteImage(row.image_url,origin)
  }))});
 };
}

export function registerKnjInventoryApi(app,deps={}){
 const handler=createKnjInventoryHandler(deps);
 app.get('/api/knj/inventory',(req,res,next)=>Promise.resolve(handler(req,res)).catch(next));
}
