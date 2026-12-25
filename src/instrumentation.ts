export async function register(){
 if(process.env.NEXT_RUNTIME==='nodejs'&&process.env.NEXT_PHASE!=='phase-production-build'){
  // WAL lets page reads proceed while background sync writes; busy_timeout avoids transient SQLITE_BUSY errors.
  try{
   const {configureSqliteConnection,ensureSchemaUpgrades}=await import('./lib/server/db');
   await configureSqliteConnection();
   await ensureSchemaUpgrades();
  }
  catch(error){console.error(`[startup] enabling SQLite WAL/upgrades failed: ${error instanceof Error?error.name:'unknown'}`);}
  const {startWorker}=await import('./lib/server/worker');startWorker();
 }
}
