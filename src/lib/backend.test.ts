import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
const testRoot=mkdtempSync(join(tmpdir(),'cinema-integration-'));
process.env.DATABASE_URL='file:'+join(testRoot,'cinema.db');
process.env.TOKEN_ENCRYPTION_KEY=randomBytes(32).toString('hex');
process.env.TRAKT_CLIENT_ID='test-client';process.env.TRAKT_ALLOWED_USERNAME='demo-user';process.env.APP_URL='https://cinema.test';process.env.DATA_DIR=testRoot;
let db:typeof import('./server/db').db;
const originalFetch=globalThis.fetch;
let ownerId='';
before(async()=>{
 const sqlite=new DatabaseSync(join(testRoot,'cinema.db'));
 for(const dir of readdirSync(join(process.cwd(),'prisma/migrations')).sort()){if(dir==='migration_lock.toml')continue;sqlite.exec(readFileSync(join(process.cwd(),'prisma/migrations',dir,'migration.sql'),'utf8'));}
 sqlite.close();db=(await import('./server/db')).db;
 const {encrypt}=await import('./server/crypto');
 const owner=await db.owner.create({data:{traktUserId:'fixture-uuid',username:'demo-user',encryptedAccessToken:encrypt('fixture-access'),encryptedRefreshToken:encrypt('fixture-refresh'),tokenExpiresAt:new Date(Date.now()+86400000)}});ownerId=owner.id;
});
after(async()=>{globalThis.fetch=originalFetch;await db.$disconnect();});
const movie=(id:string,watched_at:string|null)=>({id,watched_at,action:'scrobble',type:'movie',movie:{title:'Fixture Movie',year:2020,runtime:100,ids:{trakt:10,tmdb:20}}});
const episode={id:'9223372036854775806',watched_at:'2026-01-01T16:05:00Z',type:'episode',show:{title:'Fixture Show',ids:{trakt:11}},episode:{ids:{trakt:1001},season:1,number:1,runtime:42}};
let rows:unknown[]=[movie('9223372036854775804','2026-01-01T15:55:00Z'),movie('9223372036854775805','2026-01-01T14:00:00Z'),episode];
let stamp='2026-01-02T01:00:00Z',failPage=0,historyRequests=0,changeDuringRun=false;
function installHistoryMock(){globalThis.fetch=async(input,init)=>{
 const url=new URL(String(input));assert.equal(init?.method,'GET');assert.match(new Headers(init?.headers).get('User-Agent')||'',/^CinemaWorkshop\/0\.2/);assert.equal(new Headers(init?.headers).get('Accept'),'application/json');
 if(url.pathname==='/sync/last_activities')return Response.json({all:changeDuringRun?stamp+'changed':stamp});
 assert.equal(url.pathname,'/sync/history');historyRequests++;
 const page=Number(url.searchParams.get('page')),start=url.searchParams.get('start_at');
 let selected=rows;
 if(start)selected=rows.filter(v=>{const r=v as {watched_at:string|null};return r.watched_at&&r.watched_at>=start;});
 const limit=url.searchParams.get('limit')==='1'?1:2;
 if(page===failPage)return new Response(null,{status:403});
 const slice=selected.slice((page-1)*limit,page*limit);
 return Response.json(slice,{headers:{'X-Pagination-Page':String(page),'X-Pagination-Page-Count':String(Math.ceil(selected.length/limit)),'X-Pagination-Item-Count':String(selected.length)}});
};}
test('AES-GCM encryption authenticates ciphertext and PKCE matches RFC test vector',async()=>{
 const {encrypt,decrypt,challenge}=await import('./server/crypto');const encrypted=encrypt('secret-fixture');assert.notEqual(encrypted,'secret-fixture');assert.equal(decrypt(encrypted),'secret-fixture');assert.throws(()=>decrypt(encrypted.slice(0,-3)+'abc'));
 assert.equal(challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});
test('64-bit history IDs survive JSON parsing exactly and business writes are blocked',async()=>{
 const {parseTrakt,readTrakt}=await import('./server/trakt');assert.equal((parseTrakt('{"id":9223372036854775807}') as {id:string}).id,'9223372036854775807');
 await assert.rejects(readTrakt('/sync/history/remove','fixture'),/BLOCKED/);await assert.rejects(readTrakt('/sync/ratings','fixture'),/BLOCKED/);
});
test('OAuth token and revoke use the current official authentication host',async()=>{
 const {oauthPost}=await import('./server/trakt');const paths:string[]=[];
 globalThis.fetch=async(input,init)=>{const url=new URL(String(input));assert.equal(url.origin,'https://auth.trakt.tv');assert.equal(init?.method,'POST');assert.match(new Headers(init?.headers).get('User-Agent')||'',/^CinemaWorkshop\/0\.2/);assert.equal(new Headers(init?.headers).get('Accept'),'application/json');paths.push(url.pathname);return url.pathname==='/oauth/token'?Response.json({access_token:'host-fixture',refresh_token:'host-refresh',expires_in:3600,created_at:Math.floor(Date.now()/1000)}):new Response(null,{status:200});};
 await oauthPost('token',{grant_type:'authorization_code',client_id:'fixture',code:'fixture',code_verifier:'fixture',redirect_uri:'https://cinema.test/api/auth/callback'});await oauthPost('revoke',{client_id:'fixture',token:'fixture'});assert.deepEqual(paths,['/oauth/token','/oauth/revoke']);
});
test('OAuth callback rejects an invalid state before making any network request',async()=>{
 globalThis.fetch=async()=>{throw Error('NETWORK_MUST_NOT_RUN');};
 const callback=await import('../app/api/auth/callback/route');
 const response=await callback.GET(new Request('https://cinema.test/api/auth/callback?state=x&code=y',{headers:{cookie:'cinema_oauth=z'}}));
 assert.equal(response.status,307);assert.match(response.headers.get('location')!,/error=state/);assert.equal(await db.session.count(),0);
});
test('OAuth callback enforces fixed account ID even when another account uses the allowed username',async()=>{
 const {hash,encrypt}=await import('./server/crypto');await db.oAuthAttempt.create({data:{id:hash('fixture-state'),verifier:encrypt('fixture-verifier'),expiresAt:new Date(Date.now()+60000)}});
 const calls:string[]=[];
 globalThis.fetch=async(input)=>{const path=new URL(String(input)).pathname;calls.push(path);if(path==='/oauth/token')return Response.json({access_token:'bad-user-access',refresh_token:'bad-user-refresh',expires_in:86400,created_at:Math.floor(Date.now()/1000)});if(path==='/oauth/revoke')return new Response(null,{status:200});return Response.json({user:{username:'demo-user',ids:{uuid:'wrong-fixed-uuid'}}});};
 const response=await (await import('../app/api/auth/callback/route')).GET(new Request('https://cinema.test/api/auth/callback?state=fixture-state&code=code',{headers:{cookie:'cinema_oauth=fixture-state'}}));
 assert.match(response.headers.get('location')!,/error=account/);assert.ok(calls.includes('/oauth/revoke'));assert.equal(await db.session.count(),0);
});
test('OAuth success stores encrypted tokens, rotates state, and issues HttpOnly Secure session',async()=>{
 const {hash,encrypt}=await import('./server/crypto');await db.oAuthAttempt.create({data:{id:hash('good-state'),verifier:encrypt('good-verifier'),expiresAt:new Date(Date.now()+60000)}});
 globalThis.fetch=async(input,init)=>{const path=new URL(String(input)).pathname;if(path==='/oauth/token'){const body=JSON.parse(String(init?.body));assert.equal(body.code_verifier,'good-verifier');assert.ok(!body.client_secret);return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:86400,created_at:Math.floor(Date.now()/1000)});}return Response.json({user:{username:'demo-user',ids:{uuid:'fixture-uuid'}}});};
 const response=await (await import('../app/api/auth/callback/route')).GET(new Request('https://cinema.test/api/auth/callback?state=good-state&code=code',{headers:{cookie:'cinema_oauth=good-state'}}));
 assert.equal(response.headers.get('location'),'https://cinema.test/');assert.match(response.headers.get('set-cookie')!,/HttpOnly/);assert.match(response.headers.get('set-cookie')!,/Secure/);assert.equal(await db.oAuthAttempt.count(),0);assert.equal(await db.session.count(),1);
 const owner=await db.owner.findUniqueOrThrow({where:{id:ownerId}});assert.notEqual(owner.encryptedAccessToken,'fixture-access');
});
test('session expires, CSRF rejects cross-origin writes, logout invalidates only current session',async()=>{
 const {createSession,sessionByToken,checkMutation}=await import('./server/session');const session=await createSession(ownerId),found=(await sessionByToken(session.token))!;assert.ok(found);
 assert.throws(()=>checkMutation(new Request('https://cinema.test/api/settings',{method:'POST',headers:{origin:'https://evil.test','x-csrf-token':session.csrf}}),found),/CSRF/);
 const response=await (await import('../app/api/auth/logout/route')).POST(new Request('https://cinema.test/api/auth/logout',{method:'POST',headers:{origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`}}));
 assert.equal(response.status,200);assert.equal(await sessionByToken(session.token),null);assert.equal(await db.session.count(),1);
 const expired=await createSession(ownerId);const {hash}=await import('./server/crypto');await db.session.update({where:{id:hash(expired.token)},data:{expiresAt:new Date(0)}});assert.equal(await sessionByToken(expired.token),null);await db.session.deleteMany({where:{expiresAt:{lt:new Date()}}});
});
test('full pagination imports repeated watches and episode-specific runtimes without duplicates',async()=>{
 installHistoryMock();const result=await (await import('./server/sync')).syncOwner(ownerId,true);assert.equal(result.complete,true);assert.equal(await db.watchEvent.count(),3);assert.equal(await db.media.count(),2);
 const repeated=await db.watchEvent.count({where:{mediaId:'movie:10'}});assert.equal(repeated,2);
 await (await import('./server/sync')).syncOwner(ownerId,true);assert.equal(await db.watchEvent.count(),3);
 const archive=await (await import('./server/archive')).loadArchive(ownerId,'fixture-csrf');const stats=(await import('./archive')).summarize(archive.events,archive.works);assert.equal(stats.total,3);assert.equal(stats.minutes,242);assert.equal(stats.movies,1);assert.equal(stats.shows,1);assert.equal(stats.activeDays,2);
});
test('failed page keeps prior records, checkpoints and resumes only a stable source snapshot',async()=>{
 rows.push(movie('9223372036854775807','2026-01-01T13:00:00Z'));stamp='2026-01-03';failPage=2;installHistoryMock();
 let result=await (await import('./server/sync')).syncOwner(ownerId,true);assert.ok(result.error);assert.equal(await db.watchEvent.count(),3);assert.equal((await db.syncState.findUniqueOrThrow({where:{ownerId}})).completedPage,1);
 failPage=0;await db.syncState.update({where:{ownerId},data:{retryAt:null}});result=await (await import('./server/sync')).syncOwner(ownerId);assert.equal(result.complete,true);assert.equal(await db.watchEvent.count(),4);
});
test('recent delta detects backdated insert by count mismatch and full reconcile includes unknown dates',async()=>{
 rows.push(movie('9223372036854775808','2020-01-01T00:00:00Z'));rows.push(movie('9223372036854775809',null));stamp='2026-02-01';installHistoryMock();
 const sync=await import('./server/sync');let result=await sync.syncOwner(ownerId);assert.equal(result.reconcileRequired,true);
 result=await sync.syncOwner(ownerId);assert.equal(result.complete,true);assert.equal(await db.watchEvent.count(),6);
 const data=await (await import('./server/archive')).loadArchive(ownerId,'fixture');const stats=(await import('./archive')).summarize(data.events,data.works);assert.equal(stats.unknownDate,1);assert.ok(!stats.days.has('unknown'));
});
test('full reconciliation reflects remote removal locally and does not issue any Trakt write',async()=>{
 rows=rows.slice(1);stamp='2026-02-02';installHistoryMock();await (await import('./server/sync')).syncOwner(ownerId,true);assert.equal(await db.watchEvent.count(),5);assert.ok(historyRequests>1);
});
test('source changes during pagination never cause local deletions or a false completed status',async()=>{
 installHistoryMock();const delegate=globalThis.fetch;let activityCalls=0;
 globalThis.fetch=async(input,init)=>{if(new URL(String(input)).pathname==='/sync/last_activities'){activityCalls++;return Response.json({all:activityCalls>1?'changed-after-pagination':stamp});}return delegate(input,init);};
 const result=await (await import('./server/sync')).syncOwner(ownerId,true);assert.equal(result.error,'HISTORY_CHANGED');assert.equal(await db.watchEvent.count(),5);assert.equal((await db.syncState.findUniqueOrThrow({where:{ownerId}})).status,'failed');
 installHistoryMock();await db.syncState.update({where:{ownerId},data:{retryAt:null}});assert.equal((await (await import('./server/sync')).syncOwner(ownerId,true)).complete,true);
});
test('persistent lease prevents two concurrent syncs',async()=>{
 await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()+60000)}});assert.equal((await (await import('./server/sync')).syncOwner(ownerId,true)).busy,true);await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:null}});
});
test('rate limits honor long Retry-After without retrying in a loop',async()=>{
 let calls=0;const response=async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'300'}});};
 const {readTrakt,TraktError}=await import('./server/trakt');await assert.rejects(readTrakt('/sync/history','fixture',{},response),error=>error instanceof TraktError&&error.retryAfter===300);assert.equal(calls,1);
});
test('concurrent token refresh uses a single rotating refresh token',async()=>{
 await db.owner.update({where:{id:ownerId},data:{tokenExpiresAt:new Date(0)}});let calls=0;
 globalThis.fetch=async(input,init)=>{assert.equal(new URL(String(input)).pathname,'/oauth/token');const body=JSON.parse(String(init?.body));assert.equal(body.redirect_uri,'https://cinema.test/api/auth/callback');calls++;return Response.json({access_token:'refreshed-access',refresh_token:'rotated-refresh',expires_in:86400,created_at:Math.floor(Date.now()/1000)});};
 const {accessToken}=await import('./server/trakt');const tokens=await Promise.all([accessToken(ownerId),accessToken(ownerId)]);assert.deepEqual(tokens,['refreshed-access','refreshed-access']);assert.equal(calls,1);
});
test('avatar rejects disguised/oversize content and returns stripped 256px WebP',async()=>{
 const {avatarImage}=await import('./server/avatar');const input=await sharp({create:{width:400,height:300,channels:3,background:'#59738f'}}).png().toBuffer();
 const result=await avatarImage(input,'image/png',{x:.125,y:0,size:1});const info=await sharp(result).metadata();assert.equal(info.width,256);assert.equal(info.height,256);assert.equal(info.format,'webp');assert.equal(info.exif,undefined);
 await assert.rejects(avatarImage(Buffer.from('<svg/>'),'image/png',{x:0,y:0,size:1}),/FILE_INVALID/);await assert.rejects(avatarImage(input,'image/jpeg',{x:0,y:0,size:1}),/FILE_INVALID/);await assert.rejects(avatarImage(Buffer.alloc(6*1024*1024),'image/png',{x:0,y:0,size:1}),/TOO_LARGE/);
});
test('image URLs cannot target local or arbitrary network services',async()=>{
 const {allowedArtwork}=await import('./server/metadata');assert.equal(allowedArtwork('walter-r2.trakt.tv/images/poster.webp').hostname,'walter-r2.trakt.tv');assert.equal(allowedArtwork('media.trakt.tv/images/poster.webp').hostname,'media.trakt.tv');assert.throws(()=>allowedArtwork('http://127.0.0.1:8080/'));assert.throws(()=>allowedArtwork('https://evil.test/x'));assert.throws(()=>allowedArtwork('https://image.tmdb.org:444/x'));
});
test('backup has matching hashes, complete DB and avatar; tampering is detected',async()=>{
 const {createBackup,verifyBackup}=await import('./server/backup');const avatar='12345678-1234-1234-1234-123456789012.webp';mkdirSync(join(testRoot,'avatars'));writeFileSync(join(testRoot,'avatars',avatar),await sharp({create:{width:256,height:256,channels:3,background:'#456'}}).webp().toBuffer());await db.owner.update({where:{id:ownerId},data:{avatarPath:avatar}});
 const folder=await createBackup(join(testRoot,'cinema.db'),testRoot,join(testRoot,'backups'));await verifyBackup(folder);
 const snapshot=new DatabaseSync(join(folder,'cinema.db'),{readOnly:true});assert.equal(snapshot.prepare('SELECT COUNT(*) AS count FROM WatchEvent').get()?.count,5);snapshot.close();
 const target=join(testRoot,'restore-test');const restore=spawnSync(process.execPath,['--import','tsx','scripts/backup.ts','restore-copy',folder,target],{cwd:process.cwd(),env:process.env,encoding:'utf8'});assert.equal(restore.status,0,restore.stderr);const restored=new DatabaseSync(join(target,'cinema.db'),{readOnly:true});assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM WatchEvent').get()?.n,5);assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM Session').get()?.n,0);assert.equal(restored.prepare('SELECT avatarPath FROM Owner').get()?.avatarPath,avatar);restored.close();
 writeFileSync(join(folder,'avatars',avatar),'corrupt');await assert.rejects(verifyBackup(folder),/CHECKSUM/);
});
test('revoking this app removes tokens and all sessions without altering history',async()=>{
 const {createSession}=await import('./server/session');const session=await createSession(ownerId);
 globalThis.fetch=async(input,init)=>{assert.equal(new URL(String(input)).pathname,'/oauth/revoke');assert.equal(init?.method,'POST');return new Response(null,{status:200});};
 const response=await (await import('../app/api/auth/revoke/route')).POST(new Request('https://cinema.test/api/auth/revoke',{method:'POST',headers:{origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`}}));
 assert.equal(response.status,200);assert.equal(await db.session.count(),0);assert.equal((await db.owner.findUniqueOrThrow({where:{id:ownerId}})).encryptedAccessToken,null);assert.equal(await db.watchEvent.count(),5);
});

test('an invalid single-use refresh token requires reauthorization and invalidates sessions',async()=>{
 const {encrypt}=await import('./server/crypto');await db.owner.update({where:{id:ownerId},data:{encryptedAccessToken:encrypt('expired'),encryptedRefreshToken:encrypt('invalid-refresh'),tokenExpiresAt:new Date(0)}});
 await (await import('./server/session')).createSession(ownerId);
 globalThis.fetch=async()=>new Response(JSON.stringify({error:'invalid_grant'}),{status:400});
 await assert.rejects((await import('./server/trakt')).accessToken(ownerId),/REAUTHORIZE_REQUIRED/);assert.equal(await db.session.count(),0);assert.equal((await db.owner.findUniqueOrThrow({where:{id:ownerId}})).encryptedRefreshToken,null);
});

test('missing episode runtime does not starve later metadata and summaries supply canonical fields',async()=>{
 const {encrypt}=await import('./server/crypto');await db.owner.update({where:{id:ownerId},data:{encryptedAccessToken:encrypt('metadata-fixture'),encryptedRefreshToken:encrypt('metadata-refresh'),tokenExpiresAt:new Date(Date.now()+86400000)}});
 for(const number of [2,3]){await db.episode.create({data:{id:String(1000+number),showId:'show:11',season:1,number}});await db.watchEvent.create({data:{id:'metadata-fixture-'+number,ownerId,mediaId:'show:11',episodeId:String(1000+number),watchedAt:new Date()}});}
 const paths:string[]=[];globalThis.fetch=async(input,init)=>{assert.equal(init?.method,'GET');const path=new URL(String(input)).pathname;paths.push(path);if(path.endsWith('/translations/zh'))return Response.json([{title:'测试中文名'}]);if(path.endsWith('/episodes/3'))return Response.json({runtime:44});if(path.includes('/episodes/'))return Response.json({runtime:null});return Response.json({title:'Canonical summary',year:2021,ids:{tmdb:20},runtime:101,rating:8,votes:10});};
 const {hydrateMetadata}=await import('./server/metadata');await hydrateMetadata(ownerId,1);await hydrateMetadata(ownerId,1);assert.ok(paths.some(path=>path.endsWith('/episodes/3')));assert.equal((await db.episode.findUniqueOrThrow({where:{id:'1003'}})).runtime,44);assert.ok(await db.media.count({where:{originalTitle:'Canonical summary',year:2021}}));
});

test('history convenience snapshots cannot erase canonical titles or known single-episode runtime',async()=>{
 rows=rows.map(value=>{const row=value as Record<string,unknown>;return row.type==='episode'?{...row,episode:{...(row.episode as Record<string,unknown>),runtime:null}}:row;});
 installHistoryMock();assert.equal((await (await import('./server/sync')).syncOwner(ownerId,true)).complete,true);
 assert.equal((await db.episode.findUniqueOrThrow({where:{id:'1001'}})).runtime,42);
 assert.equal((await db.media.findUniqueOrThrow({where:{id:'movie:10'}})).originalTitle,'Canonical summary');
});

test('Cloudflare HTML failures have a distinct safe error classification',async()=>{
 const {readTrakt,TraktError}=await import('./server/trakt');
 await assert.rejects(readTrakt('/sync/history','fixture',{},async()=>new Response('<html>challenge</html>',{status:403,headers:{'Content-Type':'text/html'}})),error=>error instanceof TraktError&&error.blocked&&error.message==='TRAKT_SECURITY_CHECK');
});

test('sync recovery clears stale failed state even when remote activity matches',async()=>{
 installHistoryMock();
 const {syncOwner}=await import('./server/sync');
 assert.equal((await syncOwner(ownerId,true)).complete,true);
 await db.syncState.update({where:{ownerId},data:{status:'failed',errorCode:'REQUEST_FAILED',retryAt:new Date(0),runId:null}});
 const recovered=await syncOwner(ownerId);
 assert.equal(recovered.complete,true);
 const state=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 assert.equal(state.status,'complete');
 assert.equal(state.errorCode,null);
 assert.equal(state.retryAt,null);
});

test('failing media metadata items back off instead of starving subsequent works',async()=>{
 await db.media.create({data:{id:'movie:991',kind:'movie',originalTitle:'Broken Movie'}});
 await db.media.create({data:{id:'movie:992',kind:'movie',originalTitle:'Healthy Movie'}});
 await db.watchEvent.create({data:{id:'meta-fail-1',ownerId,mediaId:'movie:991',watchedAt:new Date()}});
 await db.watchEvent.create({data:{id:'meta-fail-2',ownerId,mediaId:'movie:992',watchedAt:new Date()}});
 await db.media.updateMany({where:{id:{in:['movie:10','show:11']}},data:{metadataAt:new Date()}});
 globalThis.fetch=async(input)=>{
  const path=new URL(String(input)).pathname;
  if(path==='/movies/991')return new Response(null,{status:500});
  if(path==='/movies/992')return Response.json({title:'Healthy Canonical',year:2025,runtime:95,ids:{},images:{poster:[]}});
  if(path.endsWith('/translations/zh'))return Response.json([{country:'cn',title:'健康影片'}]);
  if(path.includes('/episodes/'))return Response.json({runtime:42});
  return Response.json({});
 };
 const {hydrateMetadata}=await import('./server/metadata');
 await hydrateMetadata(ownerId,1);
 await hydrateMetadata(ownerId,1);
 const healthy=await db.media.findUniqueOrThrow({where:{id:'movie:992'}});
 assert.equal(healthy.chineseTitle,'健康影片');
 assert.ok(healthy.metadataAt!==null);
});

test('cleanupArtwork reclaims unreferenced episodes, expired drafts, and their protected media',async()=>{
 const {cleanupArtwork}=await import('./server/artwork-cleanup');
 await db.media.create({data:{id:'show:777',kind:'episode',originalTitle:'Orphan Show'}});
 await db.episode.create({data:{id:'77701',showId:'show:777',season:1,number:1}});
 await db.media.create({data:{id:'movie:778',kind:'movie',originalTitle:'Draft Movie'}});
 await db.manualHistoryIntent.create({data:{ownerId,kind:'movie',targetTraktId:'778',watchedAt:new Date('2025-01-01T00:00:00Z'),timezone:'UTC',title:'Draft Movie',status:'draft',updatedAt:new Date(Date.now()-45*60000)}});
 await db.media.create({data:{id:'movie:779',kind:'movie',originalTitle:'Uncertain Movie'}});
 await db.manualHistoryIntent.create({data:{ownerId,kind:'movie',targetTraktId:'779',watchedAt:new Date('2025-01-02T00:00:00Z'),timezone:'UTC',title:'Uncertain Movie',status:'uncertain',sentAt:new Date()}});
 const expiredEdit=await db.historyDateEdit.create({data:{ownerId,scope:'event',mode:'custom',timezone:'UTC',status:'draft',createdAt:new Date(Date.now()-45*60000),items:{create:{oldEventId:'old-1',mediaId:'movie:10',targetId:'10',title:'Expired Edit',newWatchedAt:new Date('2025-01-01T00:00:00Z'),originalJson:'{}'}}}});
 const activeEdit=await db.historyDateEdit.create({data:{ownerId,activeOwnerKey:ownerId,scope:'event',mode:'custom',timezone:'UTC',status:'queued',confirmedAt:new Date(),createdAt:new Date(Date.now()-45*60000),items:{create:{oldEventId:'old-2',mediaId:'movie:10',targetId:'10',title:'Active Edit',newWatchedAt:new Date('2025-01-01T00:00:00Z'),originalJson:'{}'}}}});
 const r=await cleanupArtwork(0,Date.now());
 assert.ok(r.episodesRemoved>=1);
 assert.ok(r.intentsRemoved>=1);
 assert.ok(r.dateEditsRemoved>=1);
 assert.equal(await db.media.findUnique({where:{id:'show:777'}}),null);
 assert.equal(await db.media.findUnique({where:{id:'movie:778'}}),null);
 assert.ok(await db.media.findUnique({where:{id:'movie:779'}}),'active uncertain intent still protects media');
 assert.equal(await db.historyDateEdit.findUnique({where:{id:expiredEdit.id}}),null);
 assert.equal(await db.historyDateEditItem.count({where:{operationId:expiredEdit.id}}),0);
 assert.ok(await db.historyDateEdit.findUnique({where:{id:activeEdit.id}}),'active queued edit must be kept');
 await db.historyDateEdit.delete({where:{id:activeEdit.id}});
});

test('episode 500 error advances cursor and backs off instead of blocking subsequent episode runtimes',async()=>{
 await db.syncState.update({where:{ownerId},data:{metadataCursor:null}});
 await db.episode.create({data:{id:'2001',showId:'show:11',season:2,number:1}});
 await db.episode.create({data:{id:'2002',showId:'show:11',season:2,number:2}});
 await db.watchEvent.create({data:{id:'ep-err-1',ownerId,mediaId:'show:11',episodeId:'2001',watchedAt:new Date()}});
 await db.watchEvent.create({data:{id:'ep-err-2',ownerId,mediaId:'show:11',episodeId:'2002',watchedAt:new Date()}});
 await db.media.updateMany({where:{events:{some:{ownerId}}},data:{metadataAt:new Date()}});
 await db.episode.updateMany({where:{id:{notIn:['2001','2002']}},data:{runtime:42}});
 globalThis.fetch=async(input)=>{
  const path=new URL(String(input)).pathname;
  if(path.endsWith('/seasons/2/episodes/1'))return new Response(null,{status:500});
  if(path.endsWith('/seasons/2/episodes/2'))return Response.json({runtime:51,title:'Recovered Ep'});
  return Response.json({});
 };
 const {hydrateMetadata}=await import('./server/metadata');
 await hydrateMetadata(ownerId,1);
 await hydrateMetadata(ownerId,1);
 const ep2=await db.episode.findUniqueOrThrow({where:{id:'2002'}});
 assert.equal(ep2.runtime,51);
});

test('balanced off-window insert plus deletion triggers full reconciliation instead of reporting complete',async()=>{
 installHistoryMock();
 const {syncOwner}=await import('./server/sync');
 assert.equal((await syncOwner(ownerId,true)).complete,true);
 const localBefore=await db.watchEvent.count({where:{ownerId}});
 // Replace one existing record with an off-window backdated record so total count remains identical.
 rows=rows.slice(1);
 rows.push(movie('9223372036854775999','2018-01-01T00:00:00Z'));
 stamp='2026-03-01';
 const delta=await syncOwner(ownerId);
 assert.equal(delta.reconcileRequired,true);
 assert.equal((await syncOwner(ownerId)).complete,true);
 assert.equal(await db.watchEvent.count({where:{ownerId}}),localBefore);
 assert.ok(await db.watchEvent.findUnique({where:{id:'9223372036854775999'}}));
});

test('resumed delta still detects balanced off-window swap and holds lease until exit',async()=>{
 installHistoryMock();
 const {syncOwner}=await import('./server/sync');
 assert.equal((await syncOwner(ownerId,true)).complete,true);
 // Swap an existing record with an off-window backdated record, then fail page 1 on the first recent run.
 rows=rows.slice(1);
 rows.push(movie('9223372036854776001','2017-01-01T00:00:00Z'));
 stamp='2026-03-02';
 failPage=1;
 const firstTry=await syncOwner(ownerId);
 assert.ok(firstTry.error);
 // Resume after recovery: must still detect off-window swap and require full reconciliation without releasing another caller lease.
 failPage=0;
 await db.syncState.update({where:{ownerId},data:{retryAt:null}});
 const resumed=await syncOwner(ownerId);
 assert.equal(resumed.reconcileRequired,true);
 // Verify lease ownership check: if another caller holds a newer lease when syncOwner exits (whether via reconcileRequired or normal exit), finally must NOT wipe it.
 rows=rows.slice(1);
 rows.push(movie('9223372036854776002','2016-01-01T00:00:00Z'));
 stamp='2026-03-03';
 assert.equal((await syncOwner(ownerId)).complete,true); // full sync from previous reconcileRequired
 rows=rows.slice(1);
 rows.push(movie('9223372036854776003','2015-01-01T00:00:00Z'));
 stamp='2026-03-04';
 const caller2Lease=new Date(Date.now()+999999);
 let tookOverLease=false;
 const delegate=globalThis.fetch;
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  const res=await delegate(input,init);
  // After the page-1 history check, simulate Caller 2 holding a different lease token before syncOwner's finally runs.
  if(!tookOverLease&&u.pathname==='/sync/history'&&u.searchParams.get('limit')==='1'){
   tookOverLease=true;
   await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:caller2Lease}});
  }
  return res;
 };
 try{
  const req=await syncOwner(ownerId);
  assert.deepEqual(req,{busy:true});
  const afterState=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(afterState.leaseExpiresAt?.getTime(),caller2Lease.getTime(),'finally must not clear another caller lease');
  assert.ok(afterState.lastReconciledAt,'hijacked sync must not mutate SyncState after losing lease');
  assert.deepEqual(await syncOwner(ownerId),{busy:true});
 }finally{
  globalThis.fetch=delegate;
  await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:null}});
 }
 assert.equal((await syncOwner(ownerId)).reconcileRequired,true);
 assert.equal((await syncOwner(ownerId)).complete,true);
 assert.ok(await db.watchEvent.findUnique({where:{id:'9223372036854776003'}}));
});

test('loadArchiveSnapshot and /api/archive read within one transaction and preserve 304 ETag consistency',async()=>{
 await db.media.create({data:{id:'movie:race-film',kind:'movie',originalTitle:'Race Film',chineseTitle:'并发测试电影'}});
 await db.watchEvent.create({data:{id:'race-ev-1',ownerId,mediaId:'movie:race-film',watchedAt:new Date('2026-04-01T10:00:00Z')}});
 const {loadArchiveSnapshot,archiveEtag}=await import('./server/archive');
 const session=await (await import('./server/session')).createSession(ownerId);
 const route=await import('../app/api/archive/route');
 const etag=await archiveEtag(ownerId,session.csrf);
 const notModified=await route.GET(new Request('https://cinema.test/api/archive',{headers:{cookie:`cinema_session=${session.token}`,'if-none-match':etag}}));
 assert.equal(notModified.status,304);
 // Race snapshot reads with deleting the movie's last WatchEvent + Media row; returned pairs must always stay internally consistent.
 const results=await Promise.all([
  loadArchiveSnapshot(ownerId,session.csrf),
  db.$transaction(async tx=>{
   await tx.watchEvent.deleteMany({where:{id:'race-ev-1',ownerId}});
   await tx.media.deleteMany({where:{id:'movie:race-film'}});
  }),
  loadArchiveSnapshot(ownerId,session.csrf),
 ]);
 for(const snap of [results[0],results[2]]){
  const workIds=new Set(snap.data.works.map(w=>w.id));
  for(const ev of snap.data.events){
   assert.ok(workIds.has(ev.workId),`event ${ev.id} references missing work ${ev.workId}`);
  }
 }
 const fresh=await route.GET(new Request('https://cinema.test/api/archive',{headers:{cookie:`cinema_session=${session.token}`}}));
 assert.equal(fresh.status,200);
 const body=await fresh.json() as {events:{workId:string}[];works:{id:string}[]};
 const bodyWorkIds=new Set(body.works.map(w=>w.id));
 assert.ok(body.events.every(ev=>bodyWorkIds.has(ev.workId)));
 assert.equal(bodyWorkIds.has('movie:race-film'),false);
});

test('loadArchive retains movies that have a ticketStub even after all watch events are removed',async()=>{
 await db.media.create({data:{id:'movie:888',kind:'movie',originalTitle:'Ticket Only Film',chineseTitle:'孤立票根电影'}});
 await db.ticketStub.create({data:{ownerId,mediaId:'movie:888',filePath:'aaaaaaaa-1111-2222-3333-444444444444.webp'}});
 const archive=await (await import('./server/archive')).loadArchive(ownerId,'csrf-token');
 const work=archive.works.find(w=>w.id==='movie:888');
 assert.ok(work,'movie with ticketStub must remain in works when watchEvent count is 0');
 assert.ok(work.ticketStub?.includes('movie%3A888'));
});

test('resuming sync after last page fails during final verification does not fetch past the last page',async()=>{
 installHistoryMock();
 const requestedPages:number[]=[];
 const delegate=globalThis.fetch;
 let failVerify=true;
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.pathname==='/sync/history'&&!u.searchParams.has('limit')||(u.pathname==='/sync/history'&&u.searchParams.get('limit')!=='1')){
   requestedPages.push(Number(u.searchParams.get('page')));
  }
  if(u.pathname==='/sync/last_activities'&&requestedPages.length>0&&failVerify){
   return new Response(null,{status:403});
  }
  return delegate(input,init);
 };
 try{
  const {syncOwner}=await import('./server/sync');
  stamp='2026-04-10';
  const first=await syncOwner(ownerId,true);
  assert.ok(first.error);
  failVerify=false;
  const pagesBeforeResume=[...requestedPages];
  await db.syncState.update({where:{ownerId},data:{retryAt:null}});
  const resumed=await syncOwner(ownerId);
  assert.equal(resumed.complete,true);
  assert.equal(requestedPages.length,pagesBeforeResume.length,'resume in verifying phase must not request page+1');
 }finally{
  globalThis.fetch=delegate;
 }
});

test('in-flight token refresh neither overwrites nor clears credentials from a concurrent re-login',async()=>{
 const {saveTokens,accessToken}=await import('./server/trakt');
 const {decrypt}=await import('./server/crypto');
 const {createSession}=await import('./server/session');
 // Case A: stale refresh succeeds AFTER re-login -> re-login tokens must stay intact.
 await db.owner.update({where:{id:ownerId},data:{encryptedAccessToken:'old-enc-a',encryptedRefreshToken:'old-enc-r',tokenExpiresAt:new Date(0)}});
 const {encrypt}=await import('./server/crypto');
 await saveTokens(ownerId,{access_token:'old-acc',refresh_token:'old-ref',expires_in:10,created_at:0,token_type:'bearer'});
 await db.owner.update({where:{id:ownerId},data:{tokenExpiresAt:new Date(0)}});
 globalThis.fetch=async(input)=>{
  const u=new URL(String(input));
  assert.equal(u.pathname,'/oauth/token');
  await saveTokens(ownerId,{access_token:'fresh-login-acc',refresh_token:'fresh-login-ref',expires_in:86400,created_at:Math.floor(Date.now()/1000),token_type:'bearer'});
  return Response.json({access_token:'stale-refresh-acc',refresh_token:'stale-refresh-ref',expires_in:3600,created_at:Math.floor(Date.now()/1000),token_type:'bearer'});
 };
 const tokA=await accessToken(ownerId);
 assert.equal(tokA,'fresh-login-acc');
 assert.equal(decrypt((await db.owner.findUniqueOrThrow({where:{id:ownerId}})).encryptedAccessToken!),'fresh-login-acc');

 // Case B: stale refresh fails with 400 invalid_grant AFTER re-login -> fresh tokens & session must NOT be wiped.
 await db.owner.update({where:{id:ownerId},data:{tokenExpiresAt:new Date(0)}});
 await createSession(ownerId);
 const sessionCountBefore=await db.session.count({where:{ownerId}});
 globalThis.fetch=async()=>{
  await saveTokens(ownerId,{access_token:'fresh-login-acc-2',refresh_token:'fresh-login-ref-2',expires_in:86400,created_at:Math.floor(Date.now()/1000),token_type:'bearer'});
  return new Response(JSON.stringify({error:'invalid_grant'}),{status:400});
 };
 const tokB=await accessToken(ownerId);
 assert.equal(tokB,'fresh-login-acc-2');
 assert.equal(decrypt((await db.owner.findUniqueOrThrow({where:{id:ownerId}})).encryptedAccessToken!),'fresh-login-acc-2');
 assert.equal(await db.session.count({where:{ownerId}}),sessionCountBefore);
 void encrypt;
});

test('malformed Retry-After headers fall back cleanly without breaking sync backoff or storing Invalid Date',async()=>{
 const {parseRetryAfter,readTrakt,TraktError}=await import('./server/trakt');
 assert.equal(parseRetryAfter('not-a-number',60),60);
 assert.equal(parseRetryAfter('-5',60),60);
 assert.equal(parseRetryAfter('Infinity',60),60);
 assert.equal(parseRetryAfter('99999999',60),86400);
 const futureHttp=new Date(Date.now()+120000).toUTCString();
 const parsedDate=parseRetryAfter(futureHttp,60);
 assert.ok(parsedDate>=115&&parsedDate<=125);
 await assert.rejects(
  readTrakt('/sync/history','fixture',{},async()=>new Response('',{status:429,headers:{'Retry-After':'garbage-header'}})),
  err=>err instanceof TraktError&&Number.isFinite(err.retryAfter)&&err.retryAfter>=1
 );
 globalThis.fetch=async()=>new Response('',{status:429,headers:{'Retry-After':'garbage-header'}});
 const res=await (await import('./server/sync')).syncOwner(ownerId,true);
 assert.equal(res.error,'RATE_LIMITED');
 const state=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 assert.equal(state.errorCode,'RATE_LIMITED');
 assert.ok(state.retryAt instanceof Date&&Number.isFinite(state.retryAt.getTime()));
});

test('daily backup still runs when Trakt auth configuration is missing',async()=>{
 const oldClientId=process.env.TRAKT_CLIENT_ID;
 process.env.TRAKT_CLIENT_ID='';
 const {rmSync,existsSync}=await import('node:fs');
 rmSync(join(testRoot,'backups'),{recursive:true,force:true});
 try{
  const {runWorkerTick}=await import('./server/worker');
  await runWorkerTick();
  assert.ok(existsSync(join(testRoot,'backups','.last-success')));
 }finally{
  process.env.TRAKT_CLIENT_ID=oldClientId;
 }
});

test('manual sync defaults to latest check-only, resumes interrupted full runs, deduplicates double clicks, and isolates metadata failures',async()=>{
 const {createSession}=await import('./server/session');
 const syncRoute=await import('../app/api/sync/route');
 const {executeManualSync}=await import('./server/sync');
 const {encrypt}=await import('./server/crypto');
 await db.owner.update({where:{id:ownerId},data:{encryptedAccessToken:encrypt('fixture-access'),encryptedRefreshToken:encrypt('fixture-refresh'),tokenExpiresAt:new Date(Date.now()+86400000)}});
 await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 const session=await createSession(ownerId);
 const headers={origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`,'content-type':'application/json'};

 // Invalid mode rejected cleanly.
 const badReq=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'bogus'})}));
 assert.equal(badReq.status,400);

 // Seed complete baseline via full sync, then check unchanged in 'latest' mode -> 0 history requests.
 stamp='2026-05-01';
 installHistoryMock();
 const baseRun=await executeManualSync(ownerId,'full');
 assert.equal(baseRun.complete,true);
 const beforeState=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 const beforeSuccessful=beforeState.lastSuccessfulAt?.getTime();
 const beforeChecked=beforeState.lastCheckedAt?.getTime()??0;

 const seenPaths:string[]=[];
 const showRefreshPaths:string[]=[];
 const delegate=globalThis.fetch;
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  seenPaths.push(u.pathname);
  if(u.pathname.startsWith('/shows/')&&!u.pathname.includes('/episodes/'))showRefreshPaths.push(u.pathname);
  // Force metadata fetch for missing work info to fail with 500 without marking sync failed.
  if(u.pathname.startsWith('/movies/')||u.pathname.startsWith('/shows/'))return new Response(null,{status:500});
  return delegate(input,init);
 };
 try{
  const unchanged=await executeManualSync(ownerId,'latest');
  assert.equal(unchanged.unchanged,true);
  assert.equal(seenPaths.filter(p=>p==='/sync/history').length,0,'unchanged latest sync must not query history pages');
  assert.equal(showRefreshPaths.length,0,'latest manual sync must not force-refresh non-stale shows');
  const afterUnchanged=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(afterUnchanged.status,'complete');
  assert.equal(afterUnchanged.lastSuccessfulAt?.getTime(),beforeSuccessful);
  assert.ok((afterUnchanged.lastCheckedAt?.getTime()??0)>beforeChecked);

  // Recent addition (within incremental 7-day window) uses start_at window and survives metadata failure cleanly.
  rows.unshift(movie('9223372036854776555',new Date().toISOString()));
  stamp='2026-05-02';
  await db.media.updateMany({data:{metadataAt:new Date()}}); // mark existing works fresh
  const recentQueries:string[]=[];
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));
   if(u.pathname==='/sync/history')recentQueries.push(u.search);
   if(u.pathname.startsWith('/movies/')||u.pathname.startsWith('/shows/'))return new Response(null,{status:500});
   return delegate(input,init);
  };
  const recentRes=await executeManualSync(ownerId,'latest');
  assert.equal(recentRes.complete,true);
  assert.ok(recentQueries.some(q=>q.includes('start_at=')),'recent mode must request incremental start_at');
  const afterRecent=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(afterRecent.status,'complete');
  assert.equal(afterRecent.errorCode,null);
  assert.equal(afterRecent.mode,'recent');

  // Interrupted full reconciliation is resumed when user triggers mode='full' again.
  rows.push(movie('9223372036854776556','2019-01-01T00:00:00Z'));
  stamp='2026-05-03';
  failPage=2;
  globalThis.fetch=delegate;
  const interruptedFull=await executeManualSync(ownerId,'full');
  assert.equal(interruptedFull.error,'TRAKT_HTTP_403');
  const midState=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(midState.status,'failed');
  assert.equal(midState.mode,'full');
  assert.equal(midState.completedPage,1);
  assert.ok(midState.completedCount>0);

  failPage=0;
  await db.syncState.update({where:{ownerId},data:{retryAt:null}});
  const requestedPages:number[]=[];
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));
   if(u.pathname==='/sync/history')requestedPages.push(Number(u.searchParams.get('page')));
   if(u.pathname.startsWith('/movies/')||u.pathname.startsWith('/shows/'))return new Response(null,{status:500});
   return delegate(input,init);
  };
  const resumedFull=await executeManualSync(ownerId,'full');
  assert.equal(resumedFull.complete,true);
  assert.ok(!requestedPages.includes(1),'resumed full sync must continue from page 2 instead of resetting to 0');

  // Concurrent / double-click POST /api/sync returns 202 busy when lease is active.
  await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()+60000)}});
  const busyRes=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'latest'})}));
  assert.equal(busyRes.status,202);
  const busyJson=await busyRes.json() as {busy?:boolean;sync?:{status:string}};
  assert.equal(busyJson.busy,true);
  assert.ok(busyJson.sync);
  await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:null}});
 }finally{
  globalThis.fetch=delegate;
 }
});

test('lastCheckedAt transitions atomically with running state, and slow metadata hydration neither marks sync busy nor duplicates',async()=>{
 const {createSession}=await import('./server/session');
 const syncRoute=await import('../app/api/sync/route');
 const {executeManualSync,isOwnerSyncQueued}=await import('./server/sync');
 const {hydrateMetadata}=await import('./server/metadata');
 const session=await createSession(ownerId);
 const headers={origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`,'content-type':'application/json'};
 await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null,status:'complete'}});
 const initial=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 const baselineChecked=initial.lastCheckedAt?.getTime()??0;

 // Trigger activity change and assert SyncState never exposes new lastCheckedAt with stale complete status.
 rows.unshift(movie('9223372036854776600',new Date().toISOString()));
 stamp='2026-05-04';
 installHistoryMock();
 const delegate=globalThis.fetch;
 let checkedBeforeHistory:number|undefined;
 let statusAtHistory:string|undefined;
 let checkedAtHistory:number|undefined;
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.pathname==='/sync/last_activities'){
   const res=await delegate(input,init);
   if(checkedBeforeHistory===undefined){
    checkedBeforeHistory=(await db.syncState.findUniqueOrThrow({where:{ownerId}})).lastCheckedAt?.getTime();
   }
   return res;
  }
  if(u.pathname==='/sync/history'&&!statusAtHistory){
   const st=await db.syncState.findUniqueOrThrow({where:{ownerId}});
   statusAtHistory=st.status;
   checkedAtHistory=st.lastCheckedAt?.getTime();
   return delegate(input,init);
  }
  if(u.pathname.startsWith('/movies/')||u.pathname.startsWith('/shows/'))return new Response(null,{status:500});
  return delegate(input,init);
 };
 try{
  const res=await executeManualSync(ownerId,'latest');
  assert.equal(res.complete,true);
  assert.equal(checkedBeforeHistory,baselineChecked,'lastCheckedAt must not advance before running status transition');
  assert.equal(statusAtHistory,'running');
  assert.ok((checkedAtHistory??0)>baselineChecked);

  // Now stall metadata hydration and verify manual sync queue is already released while metadata deduplicates.
  await db.media.updateMany({where:{id:'movie:10'},data:{metadataAt:null}});
  let metadataFetchCount=0;
  let releaseMetadata!:()=>void;
  const metadataGate=new Promise<void>(resolve=>{releaseMetadata=resolve;});
  let enteredMetadata!:()=>void;
  const metadataStarted=new Promise<void>(resolve=>{enteredMetadata=resolve;});
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));
   if(u.pathname.startsWith('/movies/')){
    metadataFetchCount++;
    if(metadataFetchCount===1)enteredMetadata();
    await metadataGate;
    return new Response(null,{status:404});
   }
   return delegate(input,init);
  };
  const firstRun=executeManualSync(ownerId,'latest');
  await metadataStarted;
  assert.equal(isOwnerSyncQueued(ownerId),false,'sync queue must clear before metadata hydration finishes');
  // Concurrent hydrateMetadata must deduplicate, while POST /api/sync must queue instead of returning busy.
  const dupMetadata=hydrateMetadata(ownerId,12,false);
  const secondPost=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'latest'})}));
  assert.equal(secondPost.status,202);
  const postJson=await secondPost.json() as {queued?:boolean;busy?:boolean};
  assert.equal(postJson.queued,true);
  assert.equal(postJson.busy,undefined);
  releaseMetadata();
  await Promise.all([firstRun,dupMetadata]);
  while(isOwnerSyncQueued(ownerId))await new Promise(r=>setTimeout(r,10));
  assert.equal(metadataFetchCount,1,'concurrent metadata hydration must deduplicate');
 }finally{
  globalThis.fetch=delegate;
 }
});

test('incremental sync recognizes recent and backdated confirmed manual additions without full rescan, while still catching real discrepancies',async()=>{
 const {createSession}=await import('./server/session');
 const syncRoute=await import('../app/api/sync/route');
 const {syncOwner}=await import('./server/sync');
 const session=await createSession(ownerId);
 const cookie={cookie:`cinema_session=${session.token}`};
 await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 stamp='2026-06-01';
 installHistoryMock();
 assert.equal((await syncOwner(ownerId,true)).complete,true);
 const reconciledBefore=(await db.syncState.findUniqueOrThrow({where:{ownerId}})).lastReconciledAt!.getTime();

 const delegate=globalThis.fetch;
 const itemRows=new Map<string,unknown[]>();
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.pathname.startsWith('/sync/history/movies/')){
   const list=itemRows.get(u.pathname.split('/').at(-1)!)||[];
   return Response.json(list,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':String(Math.max(1,Math.ceil(list.length/100))),'X-Pagination-Item-Count':String(list.length)}});
  }
  return delegate(input,init);
 };
 try{
  // 1) Recent manual addition already written locally via commitRemote semantics.
  const recentAt=new Date();
  const recentEvent={id:'9223372036854777101',watched_at:recentAt.toISOString(),action:'scrobble',type:'movie',movie:{title:'Manual Recent',year:2025,runtime:110,ids:{trakt:77,tmdb:770}}};
  rows.unshift(recentEvent);
  await db.media.create({data:{id:'movie:77',kind:'movie',originalTitle:'Manual Recent',year:2025,tmdbId:'770',runtime:110}});
  await db.watchEvent.create({data:{id:recentEvent.id,ownerId,mediaId:'movie:77',watchedAt:recentAt,action:'scrobble'}});
  await db.manualHistoryIntent.create({
   data:{ownerId,kind:'movie',targetTraktId:'77',watchedAt:recentAt,timezone:'Asia/Shanghai',title:'Manual Recent',status:'confirmed',remoteEventId:recentEvent.id,confirmedAt:new Date(Date.now()+10)},
  });
  await db.syncState.update({where:{ownerId},data:{lastCheckedAt:null,runId:null,completedPage:0,completedCount:0,expectedCount:null,mode:'recent',status:'pending'}});
  stamp='2026-06-02';

  const getBefore=await (await syncRoute.GET(new Request('https://cinema.test/api/sync',{headers:cookie}))).json() as {sync:{pendingManualKind:string|null}};
  assert.equal(getBefore.sync.pendingManualKind,'movie');

  const resRecent=await syncOwner(ownerId);
  assert.equal(resRecent.complete,true,'recent confirmed manual addition must complete without full reconcile');
  assert.equal((await db.syncState.findUniqueOrThrow({where:{ownerId}})).lastReconciledAt?.getTime(),reconciledBefore);
  const getAfter=await (await syncRoute.GET(new Request('https://cinema.test/api/sync',{headers:cookie}))).json() as {sync:{pendingManualKind:string|null;mode:string|null}};
  assert.equal(getAfter.sync.pendingManualKind,null);
  assert.equal(getAfter.sync.mode,'recent');

  // 2) Backdated manual addition (outside incremental window) verified via per-item history lookup.
  const oldAt=new Date('2018-01-01T12:00:00.000Z');
  const oldEvent={id:'9223372036854777102',watched_at:oldAt.toISOString(),action:'scrobble',type:'movie',movie:{title:'Manual Backdated',year:2018,runtime:100,ids:{trakt:88,tmdb:880}}};
  rows.push(oldEvent);
  itemRows.set('88',[oldEvent]);
  await db.media.create({data:{id:'movie:88',kind:'movie',originalTitle:'Manual Backdated',year:2018,tmdbId:'880',runtime:100}});
  await db.watchEvent.create({data:{id:oldEvent.id,ownerId,mediaId:'movie:88',watchedAt:oldAt,action:'scrobble'}});
  await db.manualHistoryIntent.create({
   data:{ownerId,kind:'movie',targetTraktId:'88',watchedAt:oldAt,timezone:'Asia/Shanghai',title:'Manual Backdated',status:'confirmed',remoteEventId:oldEvent.id,confirmedAt:new Date(Date.now()+20)},
  });
  await db.syncState.update({where:{ownerId},data:{lastCheckedAt:null,runId:null,completedPage:0,completedCount:0,expectedCount:null,mode:'recent',status:'pending'}});
  stamp='2026-06-03';

  const resOld=await syncOwner(ownerId);
  assert.equal(resOld.complete,true,'backdated confirmed manual addition must verify per-item and avoid full reconcile');
  assert.equal((await db.syncState.findUniqueOrThrow({where:{ownerId}})).mode,'recent');

  // 3) Real remote discrepancy alongside or after manual add still triggers full reconcile.
  rows.pop(); // remove an old item remotely so server count mismatches local count
  stamp='2026-06-04';
  const resMismatch=await syncOwner(ownerId);
  assert.equal(resMismatch.reconcileRequired,true,'real remote count mismatch must still trigger full reconciliation');
 }finally{
  globalThis.fetch=delegate;
 }
});

test('unchanged sync check updates /api/sync lastCheckedAt without busting /api/archive 304 ETag',async()=>{
 const {createSession}=await import('./server/session');
 const {archiveEtag}=await import('./server/archive');
 const archiveRoute=await import('../app/api/archive/route');
 const syncRoute=await import('../app/api/sync/route');
 const {syncOwner}=await import('./server/sync');
 const session=await createSession(ownerId);
 const cookie={cookie:`cinema_session=${session.token}`};
 await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 stamp='2026-07-01';
 installHistoryMock();
 assert.equal((await syncOwner(ownerId,true)).complete,true);
 const beforeSync=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 const etagBefore=await archiveEtag(ownerId,session.csrf);

 const unchanged=await syncOwner(ownerId);
 assert.equal(unchanged.unchanged,true);
 const syncJson=await (await syncRoute.GET(new Request('https://cinema.test/api/sync',{headers:cookie}))).json() as {sync:{lastCheckedAt:string|null}};
 assert.ok(new Date(syncJson.sync.lastCheckedAt!).getTime()>(beforeSync.lastCheckedAt?.getTime()??0));
 const etagAfter=await archiveEtag(ownerId,session.csrf);
 assert.equal(etagAfter,etagBefore,'unchanged lastCheckedAt bump must not alter archive ETag');
 const archiveRes=await archiveRoute.GET(new Request('https://cinema.test/api/archive',{headers:{...cookie,'if-none-match':etagBefore}}));
 assert.equal(archiveRes.status,304);
});

test('sync validates pagination totals/page counts and pauses cleanly at per-run page cap without losing progress',async()=>{
 const {syncOwner}=await import('./server/sync');
 await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 const delegate=globalThis.fetch;
 try{
  // Bogus upstream pageCount > itemCount must be rejected immediately before writing pages.
  globalThis.fetch=async input=>{
   const u=new URL(String(input));
   if(u.pathname==='/sync/last_activities')return Response.json({all:'2026-08-01'});
   return Response.json(rows.slice(0,2),{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'9999','X-Pagination-Item-Count':'3'}});
  };
  const badPagination=await syncOwner(ownerId,true);
  assert.equal(badPagination.error,'PAGINATION_INVALID');

  // Valid multi-page history bounded by maxPagesPerRun pauses at limit, preserves progress, and resumes cleanly.
  await db.syncState.update({where:{ownerId},data:{retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
  stamp='2026-08-02';
  installHistoryMock();
  const requestedPages:number[]=[];
  const histDelegate=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));
   if(u.pathname==='/sync/history')requestedPages.push(Number(u.searchParams.get('page')));
   return histDelegate(input,init);
  };
  const capped=await syncOwner(ownerId,true,{maxPagesPerRun:1});
  assert.equal(capped.paused,true);
  const mid=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(mid.status,'pending');
  assert.equal(mid.errorCode,'SYNC_BATCH_LIMIT');
  assert.equal(mid.retryAt,null);
  assert.equal(mid.completedPage,1);
  assert.ok(mid.runId,'runId must be preserved for resume after batch limit');

  requestedPages.length=0;
  const resumed=await syncOwner(ownerId,true);
  assert.equal(resumed.complete,true);
  assert.ok(!requestedPages.includes(1),'resumed sync after batch limit must continue from page 2');
 }finally{
  globalThis.fetch=delegate;
 }
});

test('cold-cache searchCatalog avoids orphan Media writes, preserves variety flags, and proxies posters safely',async()=>{
 const {searchCatalog}=await import('./server/catalog');
 const {createSession}=await import('./server/session');
 const {encrypt}=await import('./server/crypto');
 const posterRoute=await import('../app/api/poster/route');
 const pngBytes=await sharp({create:{width:12,height:12,channels:3,background:{r:40,g:80,b:120}}}).png().toBuffer();
 const beforeMedia=await db.media.count();
 const delegate=globalThis.fetch;
 let posterDownloads=0;
 globalThis.fetch=async input=>{
  const url=new URL(String(input));
  if(url.hostname==='api.trakt.tv'&&url.pathname==='/search/movie,show'){
   return Response.json([
    {type:'movie',movie:{title:'Cold Film',year:2025,ids:{trakt:71001,tmdb:71001},images:{poster:['https://image.tmdb.org/t/p/w500/cold71001.jpg']}}},
    {type:'show',show:{title:'Cold Variety',year:2025,genres:['reality'],ids:{trakt:71002,tmdb:71002},images:{poster:['https://image.tmdb.org/t/p/w500/cold71002.jpg']}}},
    {type:'show',show:{title:'Cold Drama',year:2025,genres:['drama'],ids:{trakt:71003,tmdb:71003},images:{poster:[]}}},
   ]);
  }
  if(url.href==='https://image.tmdb.org/t/p/w500/cold71001.jpg'){
   posterDownloads++;
   return new Response(new Uint8Array(pngBytes),{status:200,headers:{'Content-Type':'image/png'}});
  }
  throw new Error('Unexpected fetch in search test: '+url.href);
 };
 try{
  const results=await searchCatalog(ownerId,'all','Cold');
  assert.equal(results.length,3);
  assert.equal(results[1]?.isVariety,true);
  assert.equal(results[2]?.isVariety,false);
  assert.ok(results[0]?.poster.startsWith('/api/poster?src='));
  assert.equal(results[2]?.poster,'/poster-placeholder.svg');
  assert.equal(posterDownloads,0,'searchCatalog must not block downloading uncached posters');
  assert.equal(await db.media.count(),beforeMedia,'cold search must not insert orphan Media rows');

  const session=await createSession(ownerId);
  const headers={cookie:`cinema_session=${session.token}`};
  const posterRes=await posterRoute.GET(new Request(`https://cinema.test${results[0]!.poster}`,{headers}));
  assert.equal(posterRes.status,200);
  assert.equal(posterRes.headers.get('Content-Type'),'image/webp');
  assert.equal(posterDownloads,1);

  // Tampered, expired, and SSRF tokens must all be rejected with 404.
  assert.equal((await posterRoute.GET(new Request('https://cinema.test/api/poster?src=invalid',{headers}))).status,404);
  const expired=encrypt(JSON.stringify({p:'catalog-poster',u:'https://image.tmdb.org/t/p/w500/cold71001.jpg',exp:Date.now()-1000}));
  assert.equal((await posterRoute.GET(new Request(`https://cinema.test/api/poster?src=${encodeURIComponent(expired)}`,{headers}))).status,404);
  const ssrf=encrypt(JSON.stringify({p:'catalog-poster',u:'http://127.0.0.1:8080/secret',exp:Date.now()+60000}));
  assert.equal((await posterRoute.GET(new Request(`https://cinema.test/api/poster?src=${encodeURIComponent(ssrf)}`,{headers}))).status,404);
 }finally{
  globalThis.fetch=delegate;
 }
});

test('hydrateMetadata cools down missing episode runtimes for 7 days and does not hourly re-fetch posterless works',async()=>{
 const {hydrateMetadata}=await import('./server/metadata');
 // Clean any pending cursor/metadata items with unique new records and make sure existing items have fresh metadataAt.
 await db.media.updateMany({data:{metadataAt:new Date()}});
 await db.episode.updateMany({where:{runtime:null},data:{runtime:45}});
 await db.media.create({data:{id:'movie:72001',kind:'movie',originalTitle:'No Poster Fixture',metadataAt:null,posterPath:null}});
 await db.media.create({data:{id:'show:72002',kind:'episode',originalTitle:'Zero Runtime Show',metadataAt:new Date()}});
 await db.episode.create({data:{id:'72003',showId:'show:72002',season:1,number:1,runtime:null}});
 await db.watchEvent.createMany({data:[
  {id:'720001',ownerId,mediaId:'movie:72001',watchedAt:new Date('2026-01-01T10:00:00Z')},
  {id:'720002',ownerId,mediaId:'show:72002',episodeId:'72003',watchedAt:new Date('2026-01-01T11:00:00Z')},
 ]});
 const delegate=globalThis.fetch;
 let movieFetches=0,epFetches=0;
 globalThis.fetch=async input=>{
  const path=new URL(String(input)).pathname;
  if(path==='/movies/72001'){
   movieFetches++;
   return Response.json({title:'No Poster Fixture',runtime:95,overview:'Overview ok',images:{poster:[]}});
  }
  if(path==='/movies/72001/translations/zh')return Response.json([{country:'cn',title:'无海报作品',overview:'简介正常'}]);
  if(path==='/shows/72002/seasons/1/episodes/1'){
   epFetches++;
   return Response.json({title:'EP Zero Runtime',runtime:0});
  }
  throw new Error('Unexpected metadata fetch: '+path);
 };
 try{
  await hydrateMetadata(ownerId,5);
  assert.equal(movieFetches,1);
  assert.equal(epFetches,1);
  const updatedMedia=await db.media.findUniqueOrThrow({where:{id:'movie:72001'}});
  assert.ok(updatedMedia.metadataAt,'posterless work must advance metadataAt instead of staying null');

  // Calling hydrateMetadata immediately again must skip both cooled-down runtime=null episode and hydrated posterless movie.
  await hydrateMetadata(ownerId,5);
  assert.equal(movieFetches,1,'posterless work must not be re-fetched immediately');
  assert.equal(epFetches,1,'episode with runtime=0 must enter 7-day backoff and not wrap-retry immediately');
 }finally{
  globalThis.fetch=delegate;
  await db.watchEvent.deleteMany({where:{id:{in:['720001','720002']}}});
  await db.episode.deleteMany({where:{id:'72003'}});
  await db.media.deleteMany({where:{id:{in:['movie:72001','show:72002']}}});
 }
});

test('loadArchiveSnapshot and archiveEtag produce identical ETags including paused HistoryDateEdit state',async()=>{
 const {createSession}=await import('./server/session');
 const {archiveEtag,loadArchiveSnapshot}=await import('./server/archive');
 const session=await createSession(ownerId);
 const snap1=await loadArchiveSnapshot(ownerId,session.csrf);
 assert.equal(snap1.etag,await archiveEtag(ownerId,session.csrf));

 const pausedEdit=await db.historyDateEdit.create({
  data:{
   ownerId,activeOwnerKey:ownerId,scope:'single',mode:'uniform',timezone:'UTC',
   status:'paused',errorCode:'SYNC_PAUSED',
  },
 });
 try{
  const snap2=await loadArchiveSnapshot(ownerId,session.csrf);
  assert.equal(snap2.etag,await archiveEtag(ownerId,session.csrf));
  assert.notEqual(snap2.etag,snap1.etag);
  assert.equal(snap2.data.sync.dateEditPaused,true);
 }finally{
  await db.historyDateEdit.delete({where:{id:pausedEdit.id}});
 }
});

test('POST /api/sync allows continuing after SYNC_BATCH_LIMIT without 429 and rejects >4096B request bodies with 413',async()=>{
 const {createSession}=await import('./server/session');
 const syncRoute=await import('../app/api/sync/route');
 const {isOwnerSyncQueued}=await import('./server/sync');
 const session=await createSession(ownerId);
 const headers={origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`,'content-type':'application/json'};

 const bigBody=JSON.stringify({mode:'latest',pad:'x'.repeat(5000)});
 const tooBig=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:bigBody}));
 assert.equal(tooBig.status,413);

 const delegate=globalThis.fetch;
 try{
  stamp='2026-08-09';
  installHistoryMock();
  await db.syncState.update({where:{ownerId},data:{status:'pending',errorCode:'SYNC_BATCH_LIMIT',retryAt:null,leaseExpiresAt:null,runId:null}});
  const okPost=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'latest'})}));
  assert.equal(okPost.status,202);
  while(isOwnerSyncQueued(ownerId))await new Promise(r=>setTimeout(r,20));
  const after=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(after.leaseExpiresAt,null);
 }finally{
  globalThis.fetch=delegate;
 }
});

test('avatar processing preserves EXIF crop accuracy, serializes concurrent mutations, cleans failed/orphan avatars, and persists posterlessSeen',async()=>{
 const {avatarImage}=await import('./server/avatar');
 const {createSession}=await import('./server/session');
 const avatarRoute=await import('../app/api/avatar/route');
 const {cleanupArtwork}=await import('./server/artwork-cleanup');
 const {dataDir}=await import('./server/files');
 const session=await createSession(ownerId);
 const headers={origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`};

 // EXIF Orientation=6 on 120x60 (top half red, bottom half blue visually after auto-rotate to 60x120).
 const redLeft=await sharp({create:{width:60,height:60,channels:3,background:{r:220,g:30,b:30}}}).raw().toBuffer();
 const blueRight=await sharp({create:{width:60,height:60,channels:3,background:{r:30,g:40,b:220}}}).raw().toBuffer();
 const raw120x60=Buffer.alloc(120*60*3);
 for(let y=0;y<60;y++){
  redLeft.copy(raw120x60,y*120*3,y*60*3,(y+1)*60*3);
  blueRight.copy(raw120x60,y*120*3+60*3,y*60*3,(y+1)*60*3);
 }
 // Orientation=6 rotates 90 CW, so top visual pixels come from bottom-left? Wait: verify visual orientation directly by keeping crop on bottom-left/top-right explicitly:
 const orientedJpeg=await sharp(raw120x60,{raw:{width:120,height:60,channels:3}}).withMetadata({orientation:6}).jpeg({quality:95}).toBuffer();
 const referenceFull=await sharp(orientedJpeg).rotate().extract({left:0,top:0,width:60,height:60}).resize(256,256).raw().toBuffer();
 const outWebp=await avatarImage(orientedJpeg,'image/jpeg',{x:0,y:0,size:1});
 const outMeta=await sharp(outWebp).metadata();
 assert.equal(outMeta.width,256);
 assert.equal(outMeta.height,256);
 const outRaw=await sharp(outWebp).raw().toBuffer();
 // Average channel values must match reference EXIF rotation closely.
 const avg=(buf:Buffer,ch:number)=>buf.reduce((s,v,i)=>i%3===ch?s+v:s,0)/(buf.length/3);
 assert.ok(Math.abs(avg(outRaw,0)-avg(referenceFull,0))<15);
 assert.ok(Math.abs(avg(outRaw,2)-avg(referenceFull,2))<15);

 // Concurrent POST /api/avatar requests leave exactly 1 active file matching Owner.avatarPath and remove superseded files.
 const pngA=await sharp({create:{width:64,height:64,channels:3,background:{r:20,g:180,b:90}}}).png().toBuffer();
 const pngB=await sharp({create:{width:64,height:64,channels:3,background:{r:180,g:90,b:20}}}).png().toBuffer();
 const [rA,rB]=await Promise.all([
  avatarRoute.POST(new Request('https://cinema.test/api/avatar?x=0&y=0&size=1',{method:'POST',headers:{...headers,'content-type':'image/png'},body:new Uint8Array(pngA)})),
  avatarRoute.POST(new Request('https://cinema.test/api/avatar?x=0&y=0&size=1',{method:'POST',headers:{...headers,'content-type':'image/png'},body:new Uint8Array(pngB)})),
 ]);
 assert.equal(rA.status,200);
 assert.equal(rB.status,200);
 const avatarsDir=join(dataDir(),'avatars');
 const activeOwner=await db.owner.findUniqueOrThrow({where:{id:ownerId},select:{avatarPath:true}});
 assert.ok(activeOwner.avatarPath);
 assert.deepEqual(readdirSync(avatarsDir),[activeOwner.avatarPath]);

 // Simulated DB failure during POST unlinks newly written file without disturbing active avatar.
 const origTx=db.$transaction.bind(db);
 (db as unknown as {$transaction:typeof db.$transaction}).$transaction=(()=>Promise.reject(new Error('database write failed'))) as typeof db.$transaction;
 try{
  const failPost=await avatarRoute.POST(new Request('https://cinema.test/api/avatar?x=0&y=0&size=1',{method:'POST',headers:{...headers,'content-type':'image/png'},body:new Uint8Array(pngA)}));
  assert.equal(failPost.status,500);
  assert.deepEqual(readdirSync(avatarsDir),[activeOwner.avatarPath]);
 }finally{
  (db as unknown as {$transaction:typeof db.$transaction}).$transaction=origTx;
 }

 // Orphan avatar file & .tmp get cleaned while active Owner.avatarPath is preserved.
 writeFileSync(join(avatarsDir,'00000000-0000-0000-0000-000000000001.webp'),Buffer.from('orphan'));
 writeFileSync(join(avatarsDir,'stale.tmp'),Buffer.from('tmp'));
 await cleanupArtwork(0,Date.now()+1000);
 assert.deepEqual(readdirSync(avatarsDir),[activeOwner.avatarPath]);
 const delRes=await avatarRoute.DELETE(new Request('https://cinema.test/api/avatar',{method:'DELETE',headers}));
 assert.equal(delRes.status,200);
 assert.deepEqual(readdirSync(avatarsDir),[]);

 // posterlessSeen persists across cleanup invocations (simulating process restart).
 await db.media.create({data:{id:'movie:99001',kind:'movie',originalTitle:'Posterless Orphan',posterPath:null}});
 const t0=Date.now()+10_000;
 await cleanupArtwork(7*86400000,t0);
 assert.ok(await db.media.findUnique({where:{id:'movie:99001'}}));
 const seenRaw=JSON.parse(readFileSync(join(dataDir(),'posters','.posterless-seen.json'),'utf8')) as Record<string,number>;
 assert.equal(seenRaw['movie:99001'],t0);
 await cleanupArtwork(7*86400000,t0+86400000+1000);
 assert.equal(await db.media.findUnique({where:{id:'movie:99001'}}),null);
});

test('GET /api/avatar enforces auth, validates paths/ENOENT, and serves immutable/revalidate cache headers',async()=>{
 const {createSession}=await import('./server/session');
 const avatarRoute=await import('../app/api/avatar/route');
 const {dataDir}=await import('./server/files');
 const {avatarVersion,IMMUTABLE_PRIVATE,REVALIDATE_PRIVATE}=await import('./server/config');
 const session=await createSession(ownerId);
 const cookieHeader={cookie:`cinema_session=${session.token}`};
 const postHeaders={origin:'https://cinema.test','x-csrf-token':session.csrf,...cookieHeader};

 // Unauthenticated GET -> 401
 const unauth=await avatarRoute.GET(new Request('https://cinema.test/api/avatar'));
 assert.equal(unauth.status,401);

 // No avatar set -> 404
 await db.owner.update({where:{id:ownerId},data:{avatarPath:null}});
 const emptyRes=await avatarRoute.GET(new Request('https://cinema.test/api/avatar',{headers:cookieHeader}));
 assert.equal(emptyRes.status,404);

 // Invalid filename in DB -> 404
 await db.owner.update({where:{id:ownerId},data:{avatarPath:'../etc/passwd'}});
 const badPathRes=await avatarRoute.GET(new Request('https://cinema.test/api/avatar',{headers:cookieHeader}));
 assert.equal(badPathRes.status,404);

 // Valid UUID filename but missing on disk (ENOENT) -> 404
 await db.owner.update({where:{id:ownerId},data:{avatarPath:'11111111-1111-4111-8111-111111111111.webp'}});
 const enoentRes=await avatarRoute.GET(new Request('https://cinema.test/api/avatar',{headers:cookieHeader}));
 assert.equal(enoentRes.status,404);

 // Upload real avatar via POST then GET with matching/version-suffixed and stale v params
 const png=await sharp({create:{width:64,height:64,channels:3,background:{r:90,g:130,b:180}}}).png().toBuffer();
 const up=await avatarRoute.POST(new Request('https://cinema.test/api/avatar?x=0&y=0&size=1',{method:'POST',headers:{...postHeaders,'content-type':'image/png'},body:new Uint8Array(png)}));
 assert.equal(up.status,200);
 const updated=await db.owner.findUniqueOrThrow({where:{id:ownerId},select:{avatarPath:true}});
 const ver=avatarVersion(updated.avatarPath)!;

 const getMatch=await avatarRoute.GET(new Request(`https://cinema.test/api/avatar?v=${ver}`,{headers:cookieHeader}));
 assert.equal(getMatch.status,200);
 assert.equal(getMatch.headers.get('Content-Type'),'image/webp');
 assert.equal(getMatch.headers.get('Cache-Control'),IMMUTABLE_PRIVATE);
 const bytes=Buffer.from(await getMatch.arrayBuffer());
 assert.equal((await sharp(bytes).metadata()).format,'webp');

 const getSuffixed=await avatarRoute.GET(new Request(`https://cinema.test/api/avatar?v=${ver}-0`,{headers:cookieHeader}));
 assert.equal(getSuffixed.status,200);
 assert.equal(getSuffixed.headers.get('Cache-Control'),IMMUTABLE_PRIVATE);

 const getStale=await avatarRoute.GET(new Request('https://cinema.test/api/avatar?v=stale',{headers:cookieHeader}));
 assert.equal(getStale.status,200);
 assert.equal(getStale.headers.get('Cache-Control'),REVALIDATE_PRIVATE);

 // Cleanup
 const del=await avatarRoute.DELETE(new Request('https://cinema.test/api/avatar',{method:'DELETE',headers:postHeaders}));
 assert.equal(del.status,200);
 assert.deepEqual(readdirSync(join(dataDir(),'avatars')),[]);
});

test('SQLite connection pragmas, lock contention tolerance, dailyBackup boolean return, and worker paused skip work cleanly',async()=>{
 const {configureSqliteConnection}=await import('./server/db');
 const {sqliteDatabaseUrl,sqliteFilePath}=await import('./server/config');
 const {loadArchiveSnapshot,archiveEtag}=await import('./server/archive');
 const {createSession}=await import('./server/session');
 const {dailyBackup}=await import('./server/backup');
 const {runWorkerTick,maybeCheckpointWal}=await import('./server/worker');

 assert.equal(sqliteFilePath('file:/app/data/cinema.db?connection_limit=1&socket_timeout=15'),'/app/data/cinema.db');
 const norm=sqliteDatabaseUrl('file:/app/data/cinema.db');
 assert.ok(norm?.includes('connection_limit=1')&&norm.includes('socket_timeout=15')&&norm.includes('pool_timeout=20'));

 await configureSqliteConnection();
 const bt=await db.$queryRawUnsafe<{timeout:bigint}[]>('PRAGMA busy_timeout');
 assert.equal(Number(bt[0]?.timeout),15000);

 // Concurrent archive reads wait cleanly while an external write lock is held briefly (<15s) instead of throwing P1008.
 const session=await createSession(ownerId);
 const ext=new DatabaseSync(join(testRoot,'cinema.db'));
 ext.exec('BEGIN IMMEDIATE');
 ext.exec(`UPDATE Owner SET timezone=timezone WHERE id='${ownerId.replace(/'/g,"''")}'`);
 const snapPromise=loadArchiveSnapshot(ownerId,session.csrf);
 const etagPromise=archiveEtag(ownerId,session.csrf);
 await new Promise(r=>setTimeout(r,350));
 ext.exec('COMMIT');
 ext.close();
 const [snap,etag]=await Promise.all([snapPromise,etagPromise]);
 assert.equal(snap.etag,etag);

 // dailyBackup returns true only when an actual backup ran, and false within 24h cooldown.
 const {rmSync}=await import('node:fs');
 rmSync(join(testRoot,'backups'),{recursive:true,force:true});
 assert.equal(await dailyBackup(),true);
 assert.equal(await dailyBackup(),false);
 await maybeCheckpointWal(false);

 // Verify worker tick runs dailyBackup cooldown (no extra backup) and clean checkpointing without stray metadata calls.
 const delegate=globalThis.fetch;
 let metaFetched=false;
 const bigRows=Array.from({length:2},(_,i)=>movie(String(9223372036854779100+i),'2026-09-01T00:00:00Z'));
 await db.media.updateMany({data:{metadataAt:new Date()}});
 await db.episode.updateMany({where:{runtime:null},data:{runtime:45}});
 await db.syncState.update({where:{ownerId},data:{status:'pending',retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null,lastCheckedAt:null}});
 globalThis.fetch=async input=>{
  const u=new URL(String(input));
  if(u.pathname==='/sync/last_activities')return Response.json({all:'2026-09-02'});
  if(u.pathname==='/sync/history'){
   const page=Number(u.searchParams.get('page')||'1');
   if(page===1)return Response.json([bigRows[0]],{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'2','X-Pagination-Item-Count':'2','X-Pagination-Limit':'1'}});
   return Response.json([bigRows[1]],{headers:{'X-Pagination-Page':'2','X-Pagination-Page-Count':'2','X-Pagination-Item-Count':'2','X-Pagination-Limit':'1'}});
  }
  if(u.pathname.startsWith('/movies/')||u.pathname.startsWith('/shows/')){metaFetched=true;return new Response(null,{status:404});}
  return delegate(input);
 };
 try{
  const {syncOwner}=await import('./server/sync');
  const pausedRes=await syncOwner(ownerId,true,{maxPagesPerRun:1});
  assert.equal(pausedRes.paused,true);
  await db.media.updateMany({data:{metadataAt:new Date()}});
  await runWorkerTick();
  assert.equal(metaFetched,false,'fresh works must not trigger metadata fetches');
 }finally{
  globalThis.fetch=delegate;
  await db.syncState.update({where:{ownerId},data:{lastCheckedAt:new Date()}});
 }
});

test('syncOwner CAS lease protection prevents stale/hijacked syncs from overwriting SyncState or deleting newer events',async()=>{
 const {syncOwner}=await import('./server/sync');
 const {acquireOwnerLease,releaseOwnerLease}=await import('./server/lease');
 installHistoryMock();
 stamp='2026-10-01';
 await db.syncState.update({where:{ownerId},data:{status:'complete',retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 assert.equal((await syncOwner(ownerId,true)).complete,true);

 // Case 1: Hijack lease during /sync/history pagination -> syncOwner returns busy without marking SyncState failed.
 const delegate=globalThis.fetch;
 let competingLease:Date|null=null;
 let hijacked=false;
 stamp='2026-10-02';
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.pathname==='/sync/history'&&!hijacked){
   hijacked=true;
   await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()-1000)}});
   competingLease=await acquireOwnerLease(ownerId,60_000);
   assert.ok(competingLease);
   // Simulate competing task adding a new event and marking running:
   await db.syncState.update({where:{ownerId},data:{status:'running',errorCode:null}});
  }
  return delegate(input,init);
 };
 try{
  const res1=await syncOwner(ownerId,true);
  assert.equal(res1.busy,true);
  const st1=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(st1.status,'running');
  assert.equal(st1.errorCode,null);
  assert.equal(st1.leaseExpiresAt?.getTime(),competingLease!.getTime());
 }finally{
  globalThis.fetch=delegate;
  await releaseOwnerLease(ownerId,competingLease);
 }

 // Case 2: Hijack lease right before full-mode deleteMany (during second /sync/last_activities) -> newer WatchEvent survives!
 await db.syncState.update({where:{ownerId},data:{status:'complete',retryAt:null,leaseExpiresAt:null,errorCode:null,runId:null}});
 await db.media.upsert({where:{id:'movie:10'},update:{},create:{id:'movie:10',kind:'movie',originalTitle:'Fixture Movie'}});
 const protectedEventId='9223372036854779999';
 competingLease=null;
 hijacked=false;
 let activityCalls=0;
 stamp='2026-10-03';
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.pathname==='/sync/last_activities'){
   activityCalls++;
   if(activityCalls===2&&!hijacked){
    hijacked=true;
    await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()-1000)}});
    competingLease=await acquireOwnerLease(ownerId,60_000);
    await db.watchEvent.create({data:{id:protectedEventId,ownerId,mediaId:'movie:10',watchedAt:new Date('2026-10-03T12:00:00Z'),seenRun:'competing-run'}});
   }
  }
  return delegate(input,init);
 };
 try{
  const res2=await syncOwner(ownerId,true);
  assert.equal(res2.busy,true);
  const survived=await db.watchEvent.findUnique({where:{id:protectedEventId}});
  assert.ok(survived,'hijacked full sync must not delete WatchEvent committed by competing lease holder');
  const st2=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(st2.leaseExpiresAt?.getTime(),competingLease!.getTime());
 }finally{
  globalThis.fetch=delegate;
  await db.watchEvent.deleteMany({where:{id:protectedEventId}});
  await releaseOwnerLease(ownerId,competingLease);
 }
});

test('sync queue tokens isolate concurrent owners/tasks and POST /api/sync distinguishes cooldown 503 vs rate-limit 429',async()=>{
 const {createSession}=await import('./server/session');
 const syncRoute=await import('../app/api/sync/route');
 const {beginManualSyncQueue,clearManualSyncQueue,isOwnerSyncQueued}=await import('./server/sync');
 const tok1=beginManualSyncQueue('queue-test-owner');
 assert.ok(tok1);
 assert.equal(beginManualSyncQueue('queue-test-owner'),null,'concurrent queue attempt while active returns null');
 clearManualSyncQueue('queue-test-owner','wrong-token');
 assert.equal(isOwnerSyncQueued('queue-test-owner'),true,'wrong token must not clear active queue');
 clearManualSyncQueue('queue-test-owner',tok1!);
 assert.equal(isOwnerSyncQueued('queue-test-owner'),false);

 const session=await createSession(ownerId);
 const headers={origin:'https://cinema.test','x-csrf-token':session.csrf,cookie:`cinema_session=${session.token}`,'content-type':'application/json'};

 // Transient failure cooldown -> 503 SYNC_RETRY_COOLDOWN for latest, allowed (202) for explicit full
 await db.syncState.update({where:{ownerId},data:{status:'failed',errorCode:'TRAKT_NETWORK_FAILED',retryAt:new Date(Date.now()+60_000),leaseExpiresAt:null,runId:null}});
 const cooldownLatest=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'latest'})}));
 assert.equal(cooldownLatest.status,503);
 assert.equal(((await cooldownLatest.json()) as {error?:string}).error,'SYNC_RETRY_COOLDOWN');

 // True rate limit -> 429 RATE_LIMITED for both latest and full
 await db.syncState.update({where:{ownerId},data:{status:'failed',errorCode:'RATE_LIMITED',retryAt:new Date(Date.now()+60_000),leaseExpiresAt:null,runId:null}});
 const rlFull=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'full'})}));
 assert.equal(rlFull.status,429);
 assert.equal(((await rlFull.json()) as {error?:string}).error,'RATE_LIMITED');

 // Clear retryAt and verify full skips non-429 retryAt too:
 await db.syncState.update({where:{ownerId},data:{status:'failed',errorCode:'HISTORY_CHANGED',retryAt:new Date(Date.now()+60_000),leaseExpiresAt:null,runId:null}});
 installHistoryMock();
 stamp='2026-10-05';
 const overrideFull=await syncRoute.POST(new Request('https://cinema.test/api/sync',{method:'POST',headers,body:JSON.stringify({mode:'full'})}));
 assert.equal(overrideFull.status,202);
 while(isOwnerSyncQueued(ownerId))await new Promise(r=>setTimeout(r,20));
});

test('avatarImage clamps 1px rounding overflow on odd dimensions, zoom=2/4, and rotated EXIF orientations while rejecting true out-of-bounds',async()=>{
 const {avatarImage}=await import('./server/avatar');
 for(const [w,h] of [[1001,1001],[1003,1921],[1921,1081]] as const){
  const buf=await sharp({create:{width:w,height:h,channels:3,background:'#335577'}}).png().toBuffer();
  for(const zoom of [1.35,2,4]){
   const minSide=Math.min(w,h);
   const size=minSide/zoom;
   const x=(w-size); // panX = 1
   const y=(h-size); // panY = 1
   const out=await avatarImage(buf,'image/png',{x:x/w,y:y/h,size:size/minSide});
   const meta=await sharp(out).metadata();
   assert.equal(meta.width,256);
   assert.equal(meta.height,256);
  }
 }
 // EXIF Orientation 6 & 8 with odd dimensions (e.g. 121x61 -> oriented 61x121)
 for(const orient of [6,8] as const){
  const jpg=await sharp({create:{width:121,height:61,channels:3,background:'#664488'}}).withMetadata({orientation:orient}).jpeg().toBuffer();
  const minSide=61,orientedW=61,orientedH=121,size=minSide/2;
  const out=await avatarImage(jpg,'image/jpeg',{x:(orientedW-size)/orientedW,y:(orientedH-size)/orientedH,size:size/minSide});
  assert.equal((await sharp(out).metadata()).width,256);
 }
 const small=await sharp({create:{width:200,height:200,channels:3,background:'#123'}}).png().toBuffer();
 await assert.rejects(avatarImage(small,'image/png',{x:0.85,y:0,size:0.5}),/FILE_INVALID/);
});

test('withImageProcessSlot prioritizes interactive tasks ahead of queued background poster work',async()=>{
 const {withImageProcessSlot}=await import('./server/ticket');
 const order:string[]=[];
 let releaseBlocker!:()=>void;
 const gate=new Promise<void>(resolve=>{releaseBlocker=resolve;});
 const blocker=withImageProcessSlot(async()=>{order.push('blocker');await gate;},'background');
 const bg1=withImageProcessSlot(async()=>{order.push('bg1');},'background');
 const bg2=withImageProcessSlot(async()=>{order.push('bg2');},'background');
 const interactive=withImageProcessSlot(async()=>{order.push('interactive');},'interactive');
 releaseBlocker();
 await Promise.all([blocker,bg1,bg2,interactive]);
 assert.deepEqual(order,['blocker','interactive','bg1','bg2']);
});
