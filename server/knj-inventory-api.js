// Read-only inventory API for KNJ BOT CLOUD (Fuentes de datos, REST source).
//
// GET /api/knj/inventory?q={q}
// Header: X-Api-Key: <clave>
//
// Preferred key: generated from the CRM panel (Stock -> Conexión KNJ) by an
// owner/manager of the company. Only its sha256 hash is stored, in
// crm_knj_inventory_api_keys, created automatically on first use (no manual
// SQL, no env vars). The key's row fixes the company: it can only ever read
// that company's available inventory, never another tenant's.
//
// Legacy fallback: KNJ_INVENTORY_API_KEY + KNJ_INVENTORY_COMPANY_ID env vars
// keep working when both are set. A revoked panel key answers 401 and never
// falls through to the env key. No JWT/session is involved on the public
// endpoint; KNJ calls it server-to-server.
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {query as dbQuery,tenantContext} from './db.js';

const MAX_ROWS=50;
const escapeLike=value=>value.replace(/[\\%_]/g,ch=>'\\'+ch);
export const hashKnjKey=key=>createHash('sha256').update(String(key)).digest('hex');
export const generateKnjKey=()=>'knj_'+randomBytes(32).toString('base64url');
// Panel keys are always exactly 47 chars: 'knj_' + 43 base64url chars.
// A shorter/longer value at the endpoint means the copy/paste was cut,
// which is the live 401 of 2026-12-29: the key input was narrow, the
// clipboard API can be unavailable (non-secure origin), a manual drag
// copy missed characters, and KNJ hid the paste in a password field.
export const KNJ_KEY_PATTERN=/^knj_[A-Za-z0-9_-]{43}$/;
// Safe diagnostic fingerprint: last 6 hex chars of the sha256 hash.
// Shown in the CRM panel and in KNJ so both sides can be compared
// without ever exposing the key itself.
export const keyFingerprint=key=>hashKnjKey(key).slice(-6);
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

// Same lazy-ensure pattern as ensureUserPermissionSchema: the table appears
// on first use (panel or public endpoint), memoized per process, with a
// one-minute backoff after a failure so a broken DB is not hammered. No RLS
// is enabled on this table on purpose: the public lookup by hash must run
// before any tenant is known; every other query filters by company_id.
//
// No FOREIGN KEYs on purpose (live bug 2026-12-29, «No se pudo preparar la
// tabla de claves KNJ»): creating an FK requires the REFERENCES privilege
// on public.companies/public.users, which the production app role does not
// have (42501), even though it can CREATE in public and read/write every
// CRM table. The older auto-created tables only survived because they had
// been created by manual SQL first, so CREATE IF NOT EXISTS was a no-op.
// company_id/created_by are plain uuids; integrity is enforced by the
// handlers, which only ever write the session's own company.
let schemaReady=null,schemaRetryAt=0,schemaError=null;
export const lastKnjSchemaError=()=>schemaError;
export const resetKnjSchemaForTests=()=>{schemaReady=null;schemaRetryAt=0;schemaError=null;};
export function ensureKnjKeySchema(queryFn=dbQuery){
 if(schemaReady)return schemaReady;
 if(Date.now()<schemaRetryAt)return Promise.resolve(false);
 schemaReady=(async()=>{
  try{
   await queryFn(`CREATE TABLE IF NOT EXISTS public.crm_knj_inventory_api_keys (
     id uuid PRIMARY KEY,
     company_id uuid NOT NULL,
     key_hash text NOT NULL UNIQUE,
     created_by uuid,
     created_at timestamptz NOT NULL DEFAULT now(),
     revoked_at timestamptz,
     last_used_at timestamptz)`);
   // Tolerate a partially-created table from an earlier attempt.
   for(const column of ['company_id uuid','key_hash text','created_by uuid',
     'created_at timestamptz NOT NULL DEFAULT now()','revoked_at timestamptz',
     'last_used_at timestamptz']){
    await queryFn(`ALTER TABLE public.crm_knj_inventory_api_keys
      ADD COLUMN IF NOT EXISTS ${column}`);
   }
   // One active key per company: regenerating revokes the previous one.
   // Best-effort: the revoke-then-insert statement already enforces it, so
   // a failed index (e.g. duplicate actives from a race) must not block
   // key generation.
   try{
    await queryFn(`CREATE UNIQUE INDEX IF NOT EXISTS crm_knj_inventory_api_keys_one_active
      ON public.crm_knj_inventory_api_keys (company_id) WHERE revoked_at IS NULL`);
   }catch(indexError){
    console.error('KNJ key index unavailable (continuing):',indexError?.code||'',indexError?.message||indexError);
   }
   schemaError=null;
   return true;
  }catch(error){
   schemaRetryAt=Date.now()+60000;
   schemaReady=null;
   schemaError={code:error?.code||null,message:String(error?.message||error)};
   console.error('KNJ key schema unavailable:',schemaError.code||'',schemaError.message);
   if(['42P01','42703','42501'].includes(error?.code))return false;
   throw error;
  }
 })();
 return schemaReady;
}

export function createKnjInventoryHandler({query=dbQuery,env=process.env,runWithTenant=null,ensureSchema=null}={}){
 const ensure=ensureSchema||(()=>ensureKnjKeySchema(query));
 return async(req,res)=>{
  res.set('Cache-Control','no-store');
  const provided=String(req.headers?.['x-api-key']||'');
  if(!provided){
   return res.status(401).json({error:'Invalid API key',code:'KNJ_INVENTORY_UNAUTHORIZED',
    reason:'sin_clave',provided_length:0,provided_fingerprint:null});
  }
  const providedDiag={provided_length:provided.length,
   provided_fingerprint:keyFingerprint(provided),
   provided_format_ok:KNJ_KEY_PATTERN.test(provided)};
  const envKey=String(env.KNJ_INVENTORY_API_KEY||'');
  const envCompanyId=String(env.KNJ_INVENTORY_COMPANY_ID||'').trim();
  const envConfigured=envKey.length>=16&&Boolean(envCompanyId);
  // 1) Panel key from the database: hash lookup, company comes from the row.
  let companyId=null,keyId=null,dbFailed=false;
  try{
   if(await ensure()){
    const found=await query(
     'SELECT id,company_id,revoked_at FROM public.crm_knj_inventory_api_keys WHERE key_hash=$1',
     [hashKnjKey(provided)]);
    const row=found.rows[0];
    if(row?.revoked_at){
     return res.status(401).json({error:'Invalid API key',code:'KNJ_INVENTORY_UNAUTHORIZED',
      reason:'revocada',...providedDiag});
    }
    if(row){companyId=row.company_id;keyId=row.id;}
   }else dbFailed=true;
  }catch{dbFailed=true;}
  // 2) Legacy env fallback, only when the panel key did not resolve.
  if(!companyId&&envConfigured&&keyMatches(provided,envKey))companyId=envCompanyId;
  if(!companyId){
   // Nothing configured anywhere (no panel key table reachable, no env):
   // say so without leaking data. A merely wrong key is a plain 401.
   if(dbFailed&&!envConfigured){
    return res.status(503).json({error:'KNJ inventory API not configured',code:'KNJ_INVENTORY_NOT_CONFIGURED'});
   }
   return res.status(401).json({error:'Invalid API key',code:'KNJ_INVENTORY_UNAUTHORIZED',
    reason:'clave_no_encontrada',...providedDiag});
  }
  if(keyId){
   // Best-effort usage stamp; never block or fail the read on it.
   try{await query('UPDATE public.crm_knj_inventory_api_keys SET last_used_at=now() WHERE id=$1',[keyId]);}catch{}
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
  // Tenant context so RLS (app.company_id) sees the key's company,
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

// Panel endpoints (authenticated). Only owner/manager of the company may
// see status, generate/regenerate or revoke; the company always comes from
// the session, never from the request body. The plain key is returned once,
// in the generate response, and is never stored or shown again.
export function createKnjKeyAdminHandlers({query=dbQuery,ensureSchema=null,newKey=generateKnjKey,newId=randomUUID}={}){
 const ensure=ensureSchema||(()=>ensureKnjKeySchema(query));
 const guard=(req,res)=>{
  if(!['owner','manager'].includes(req.user?.role)||!req.user?.company_id){
   res.status(403).json({error:'Solo un administrador de la empresa puede gestionar la clave para KNJ',code:'KNJ_KEY_FORBIDDEN'});
   return false;
  }
  return true;
 };
 const ready=async res=>{
  if(await ensure())return true;
  const detail=lastKnjSchemaError();
  res.status(503).json({
   error:'No se pudo preparar la tabla de claves KNJ',
   code:'KNJ_KEY_SCHEMA_UNAVAILABLE',
   // Exact cause for the owner, no secrets: pg code + message, and the
   // one-time SQL that fixes a role without CREATE on public.
   detail:detail?`${detail.code||'error'}: ${detail.message}`:null,
   hint:'Si el rol de la app no puede crear tablas, corré una vez en la base: '+
    'CREATE TABLE public.crm_knj_inventory_api_keys (id uuid PRIMARY KEY, '+
    'company_id uuid NOT NULL, key_hash text NOT NULL UNIQUE, created_by uuid, '+
    'created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz, '+
    'last_used_at timestamptz); y dale SELECT/INSERT/UPDATE al rol de la app.'
  });
  return false;
 };
 return {
  status:async(req,res)=>{
   res.set('Cache-Control','no-store');
   if(!guard(req,res)||!await ready(res))return;
   const found=await query(
    `SELECT key_hash,created_at,last_used_at FROM public.crm_knj_inventory_api_keys
      WHERE company_id=$1 AND revoked_at IS NULL`,[req.user.company_id]);
   const row=found.rows[0];
   return res.json({configured:Boolean(row),created_at:row?.created_at||null,
    last_used_at:row?.last_used_at||null,company_id:req.user.company_id,
    fingerprint:row?.key_hash?String(row.key_hash).slice(-6):null});
  },
  generate:async(req,res)=>{
   res.set('Cache-Control','no-store');
   if(!guard(req,res)||!await ready(res))return;
   const key=newKey();
   // Revoke the previous active key and insert the new hash atomically:
   // regenerating invalidates the old key in the same statement.
   const inserted=await query(
    `WITH revoked AS (
       UPDATE public.crm_knj_inventory_api_keys SET revoked_at=now()
        WHERE company_id=$1 AND revoked_at IS NULL RETURNING id)
     INSERT INTO public.crm_knj_inventory_api_keys (id,company_id,key_hash,created_by)
     VALUES ($2,$1,$3,$4) RETURNING created_at`,
    [req.user.company_id,newId(),hashKnjKey(key),req.user.id||null]);
   // Self-verify exactly like the public endpoint will: hash lookup with
   // NO tenant context. If the row is not visible that way (RLS, partial
   // table, another database), fail here with the exact cause instead of
   // handing over a key that only ever answers 401 in KNJ.
   let verified=false;
   try{
    const check=await tenantContext.run({},()=>query(
     'SELECT company_id,revoked_at FROM public.crm_knj_inventory_api_keys WHERE key_hash=$1',
     [hashKnjKey(key)]));
    const row=check.rows[0];
    verified=Boolean(row&&!row.revoked_at&&
     String(row.company_id)===String(req.user.company_id));
   }catch{verified=false;}
   if(!verified){
    return res.status(500).json({
     error:'La clave se guardó pero no se pudo verificar como la verá KNJ; '+
      'no la uses, regenerala. Si se repite, la tabla de claves no es '+
      'visible sin contexto de empresa (RLS o base distinta).',
     code:'KNJ_KEY_VERIFY_FAILED',fingerprint:keyFingerprint(key),
     company_id:req.user.company_id});
   }
   return res.status(201).json({key,created_at:inserted.rows[0]?.created_at||null,
    fingerprint:keyFingerprint(key),key_length:key.length,
    company_id:req.user.company_id,verified:true});
  },
  revoke:async(req,res)=>{
   res.set('Cache-Control','no-store');
   if(!guard(req,res)||!await ready(res))return;
   const updated=await query(
    `UPDATE public.crm_knj_inventory_api_keys SET revoked_at=now()
      WHERE company_id=$1 AND revoked_at IS NULL RETURNING id`,[req.user.company_id]);
   return res.json({ok:true,revoked:updated.rowCount>0});
  }
 };
}

export function registerKnjInventoryApi(app,{auth,...deps}={}){
 const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next);
 const handler=createKnjInventoryHandler(deps);
 app.get('/api/knj/inventory',wrap(handler));
 if(auth){
  const admin=createKnjKeyAdminHandlers(deps);
  app.get('/api/inventory/knj-key',auth,wrap(admin.status));
  app.post('/api/inventory/knj-key',auth,wrap(admin.generate));
  app.delete('/api/inventory/knj-key',auth,wrap(admin.revoke));
 }
}
