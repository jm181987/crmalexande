import pg from 'pg';
import 'dotenv/config';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createConcurrencyLimiter} from './concurrency.js';

// Pool hardening (CRM hang fix):
// - pipeline:true lets one tenant query submit BEGIN + set_config + SQL +
//   COMMIT together (1 network round trip instead of 4 sequential ones).
// - statement/query timeouts: a slow query can no longer hold a pooled
//   connection (and a serverless invocation) until the 30 s function limit.
// - idle timeout returns connections promptly between serverless bursts.
export const pool=new pg.Pool({
  connectionString:process.env.DATABASE_URL,
  ssl:process.env.DATABASE_SSL==='true'?{rejectUnauthorized:process.env.DATABASE_SSL_REJECT_UNAUTHORIZED!=='false'}:false,
  connectionTimeoutMillis:5000,
  idleTimeoutMillis:10000,
  max:Math.max(2,Math.min(20,Number(process.env.DB_POOL_MAX)||10)),
  pipeline:true,
  statement_timeout:10000,
  query_timeout:12000,
  allowExitOnIdle:true
});
export const tenantContext=new AsyncLocalStorage();
if(process.env.TENANT_RLS_ENABLED==='true'&&process.env.TENANT_DB_CONTEXT!=='true'){
 throw new Error('TENANT_RLS_ENABLED requires TENANT_DB_CONTEXT=true');
}

// Tenant-scoped query on a dedicated connection. All four statements are
// submitted before awaiting any of them, so with pipeline mode they travel
// in a single round trip; without it pg queues them in the same order.
// SET LOCAL keeps tenant context from leaking through pooled connections.
export async function tenantQuery(client,sql,args,tenant){
 const begin=client.query('BEGIN');
 const ctx=client.query("SELECT set_config('app.company_id',$1,true)",[tenant]);
 const main=client.query(sql,args);
 const commit=client.query('COMMIT');
 begin.catch(()=>{});ctx.catch(()=>{});commit.catch(()=>{});
 try{
  await begin;await ctx;
  const result=await main;
  await commit;
  return result;
 }catch(err){
  try{await client.query('ROLLBACK')}catch{}
  throw err;
 }
}

// Dashboard fan-out (4 endpoints, Promise.all inside two of them) used to
// fire ~15 tenant queries at a pool of 10: checkouts queued past the 5 s
// connection timeout and the screen failed to load. Cap concurrent tenant
// queries below the pool size; extra work queues here instead.
const tenantLimiter=createConcurrencyLimiter(
 Math.max(2,Math.min(8,Number(process.env.DB_TENANT_CONCURRENCY)||6)));

export const query=async(sql,args=[])=>{
 const tenant=tenantContext.getStore()?.companyId;
 if(!tenant)return pool.query(sql,args);
 return tenantLimiter.run(async()=>{
  const client=await pool.connect();
  try{
   return await tenantQuery(client,sql,args,tenant);
  }finally{client.release()}
 });
};
