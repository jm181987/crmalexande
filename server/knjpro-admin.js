import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {query} from './db.js';
import {createKnjproClient,validateSettingsPatch,validateConfig} from './knjpro.js';

// Optional KNJ BOT CLOUD administrative provider. Disabled by default
// (KNJPRO_ENABLED=true required). Per-company config in crm_knjpro_settings
// (scripts/knjpro.sql, applied manually); env pilot fallback for one company.
// Token only in backend, AES-256-GCM encrypted at rest, never returned.
// Documented admin API only: no messaging/webhooks/campaigns endpoints exist.
const NUM=/^[1-9][0-9]{0,17}$/;
const secret=()=>process.env.KNJPRO_ENCRYPTION_KEY||'';
const key=()=>{if(secret().length<32)throw Object.assign(new Error('KNJPRO_ENCRYPTION_KEY missing'),{status:503});return createHash('sha256').update(secret()).digest()};
export const encryptToken=s=>{const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key(),iv),v=Buffer.concat([c.update(s,'utf8'),c.final()]);return [iv.toString('hex'),c.getAuthTag().toString('hex'),v.toString('hex')].join(':')};
const decryptToken=s=>{const [iv,tag,data]=String(s).split(':'),c=createDecipheriv('aes-256-gcm',key(),Buffer.from(iv,'hex'));c.setAuthTag(Buffer.from(tag,'hex'));return Buffer.concat([c.update(Buffer.from(data,'hex')),c.final()]).toString('utf8')};

async function companyConfig(companyId){
  try{
    const r=await query('SELECT knj_company_id,bot_id,instance_id,api_token_encrypted,enabled FROM public.crm_knjpro_settings WHERE company_id=$1',[companyId]);
    if(r.rowCount){const c=r.rows[0];return {source:'db',enabled:c.enabled===true,knj_company_id:c.knj_company_id?String(c.knj_company_id):null,bot_id:c.bot_id?String(c.bot_id):null,instance_id:c.instance_id?String(c.instance_id):null,token:c.api_token_encrypted?decryptToken(c.api_token_encrypted):null}}
  }catch(e){if(e?.code!=='42P01')throw e}
  if(process.env.KNJPRO_CRM_COMPANY_ID&&String(companyId)===process.env.KNJPRO_CRM_COMPANY_ID)
    return {source:'env',enabled:true,knj_company_id:process.env.KNJPRO_COMPANY_ID||null,bot_id:process.env.KNJPRO_BOT_ID||null,instance_id:process.env.KNJPRO_INSTANCE_ID||null,token:process.env.KNJPRO_API_TOKEN||null};
  return null;
}

export function registerKnjproAdmin(app,auth){
  const root='/api/knjpro';
  function guard(req,res,next){
    res.set('Cache-Control','no-store');
    if(req.user?.role!=='owner'||req.user?.support_mode)return res.status(403).json({error:'Forbidden'});
    if(process.env.KNJPRO_ENABLED!=='true')return res.status(404).json({error:'KNJ not enabled'});
    next();
  }
  const route=(method,path,handler)=>app[method](root+path,auth,guard,async(req,res)=>{
    try{await handler(req,res)}catch(err){
      if(err instanceof TypeError)return res.status(400).json({error:err.message});
      res.status(err.status===429?429:err.status||502).json({error:err.status?err.message:'KNJ request failed'});
    }
  });
  async function configured(req,res){
    const cfg=await companyConfig(req.user.company_id);
    if(!cfg||!cfg.enabled){res.status(404).json({error:'KNJ not enabled for this company'});return null}
    if(!cfg.token||!NUM.test(cfg.instance_id||'')){res.status(503).json({error:'KNJ not configured'});return null}
    return {...cfg,client:createKnjproClient({token:cfg.token})};
  }
  route('get','/config',async(req,res)=>{
    const cfg=await companyConfig(req.user.company_id).catch(()=>null);
    res.json({enabled:!!cfg?.enabled,configured:!!cfg?.token,source:cfg?.source||null,knj_company_id:cfg?.knj_company_id||null,bot_id:cfg?.bot_id||null,instance_id:cfg?.instance_id||null,messaging:false});
  });
  route('put','/config',async(req,res)=>{
    const v=validateConfig(req.body);
    const existing=await query('SELECT api_token_encrypted FROM public.crm_knjpro_settings WHERE company_id=$1',[req.user.company_id]).catch(e=>{if(e?.code==='42P01')throw Object.assign(new Error('Run scripts/knjpro.sql first'),{status:503});throw e});
    const encrypted=v.api_token?encryptToken(v.api_token):existing.rows[0]?.api_token_encrypted||null;
    if(v.enabled&&!encrypted)throw new TypeError('Token required to enable KNJ');
    await query(`INSERT INTO public.crm_knjpro_settings(company_id,knj_company_id,bot_id,instance_id,api_token_encrypted,enabled)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(company_id) DO UPDATE SET knj_company_id=EXCLUDED.knj_company_id,bot_id=EXCLUDED.bot_id,instance_id=EXCLUDED.instance_id,api_token_encrypted=EXCLUDED.api_token_encrypted,enabled=EXCLUDED.enabled,updated_at=now()`,
      [req.user.company_id,v.knj_company_id,v.bot_id,v.instance_id,encrypted,v.enabled]);
    res.json({saved:true,enabled:v.enabled,configured:!!encrypted});
  });
  route('get','/status',async(req,res)=>{const c=await configured(req,res);if(c)res.json(await c.client.instance(c.instance_id))});
  route('get','/qr',async(req,res)=>{const c=await configured(req,res);if(c)res.type('png').send(Buffer.from(await c.client.qr(c.instance_id,'png')))});
  route('get','/settings',async(req,res)=>{const c=await configured(req,res);if(!c)return;if(!NUM.test(c.bot_id||''))return res.status(503).json({error:'KNJ bot not configured'});res.json(await c.client.settings(c.bot_id))});
  route('patch','/settings',async(req,res)=>{
    if(req.body?.confirm!==true)throw new TypeError('Explicit confirmation required');
    const patch=validateSettingsPatch(req.body.settings);
    const c=await configured(req,res);if(!c)return;
    if(!NUM.test(c.bot_id||''))return res.status(503).json({error:'KNJ bot not configured'});
    res.json(await c.client.updateSettings(c.bot_id,patch));
  });
  route('post','/actions',async(req,res)=>{
    const c=await configured(req,res);if(!c)return;
    res.json(await c.client.action(c.instance_id,req.body?.action,req.body?.confirm===true));
  });
}
