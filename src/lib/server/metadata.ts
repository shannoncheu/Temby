import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { safeError } from './config';
import { db } from './db';
import { ownerRead, TraktError, traktUserAgent } from './trakt';
import { object, string, integer, id } from './history';
import { atomicFile, boundedBody, dataDir } from './files';
import { withImageProcessSlot } from './ticket';
const mediaBackoff = ((globalThis as unknown as { cinemaMediaBackoff?: Map<string, number> }).cinemaMediaBackoff ??= new Map());
const mediaPosterFailures = ((globalThis as unknown as { cinemaMediaPosterFailures?: Map<string, number> }).cinemaMediaPosterFailures ??= new Map());
const episodeBackoff = ((globalThis as unknown as { cinemaEpisodeBackoff?: Map<string, number> }).cinemaEpisodeBackoff ??= new Map());
const activeMetadataOwners = ((globalThis as unknown as { cinemaActiveMetadataOwners?: Set<string> }).cinemaActiveMetadataOwners ??= new Set());
const posterInflights = ((globalThis as unknown as { cinemaPosterInflights?: Map<string, Promise<string>> }).cinemaPosterInflights ??= new Map());
const EPISODE_MISSING_RUNTIME_COOLDOWN_MS = 7 * 86400000;
const hasCjk = (s: string | null | undefined) => !!s && /[\u3400-\u9fff]/.test(s);
function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number) {
 if (map.has(key)) map.delete(key);
 while (map.size >= maxSize) {
  const oldest = map.keys().next().value;
  if (oldest === undefined) break;
  map.delete(oldest);
 }
 map.set(key, value);
}
function activeBackoffIds(map: Map<string, number>, now: number): string[] {
 const blocked: string[] = [];
 for (const [entryId, until] of map) {
  if (until <= now) map.delete(entryId);
  else blocked.push(entryId);
 }
 return blocked.slice(-5000);
}
export function allowedArtwork(raw:string){
 const url=new URL(raw.startsWith('https://')?raw:`https://${raw}`);
 if(url.protocol!=='https:'||!['walter-r2.trakt.tv','media.trakt.tv','image.tmdb.org'].includes(url.hostname)||url.port||url.username||url.password)throw new Error('ARTWORK_URL_BLOCKED');
 return url;
}
export async function cachePoster(raw:string){
 const url=allowedArtwork(raw);
 const name=createHash('sha256').update(raw).digest('hex')+'.webp';
 const existing=await stat(join(dataDir(),'posters',name)).catch(()=>null);
 if(existing){
  const now=new Date();
  await utimes(join(dataDir(),'posters',name),now,now).catch(()=>{});
  return name;
 }
 const inflight=posterInflights.get(name);
 if(inflight)return inflight;
 const task=(async()=>{
  const response=await fetch(url,{headers:{'User-Agent':traktUserAgent()},redirect:'error',signal:AbortSignal.timeout(20000)});if(!response.ok)throw new Error('ARTWORK_UNAVAILABLE');
  const raw=await boundedBody(response,5*1024*1024);
  const image=await withImageProcessSlot(()=>sharp(raw,{limitInputPixels:20_000_000}).rotate().resize({width:400,withoutEnlargement:true}).webp({quality:80}).toBuffer(),'background');
  await atomicFile('posters',name,image);
  return name;
 })();
 posterInflights.set(name,task);
 try{return await task;}
 finally{if(posterInflights.get(name)===task)posterInflights.delete(name);}
}
export async function hydrateMetadata(ownerId:string,limit=12,refreshShows=false){
 if(activeMetadataOwners.has(ownerId))return;
 activeMetadataOwners.add(ownerId);
 try{
 const movieStale=new Date(Date.now()-30*86400000);
 const showStale=new Date(Date.now()-86400000);
 const showCondition=refreshShows?{kind:{not:'movie'}}:{kind:{not:'movie'},metadataAt:{lt:showStale}};
 const blockedIds=activeBackoffIds(mediaBackoff,Date.now());
 const media=await db.media.findMany({where:{...(blockedIds.length?{id:{notIn:blockedIds}}:{}),events:{some:{ownerId}},OR:[{metadataAt:null},{kind:'movie',metadataAt:{lt:movieStale}},showCondition]},orderBy:{metadataAt:'asc'},take:limit});
 for(const work of media){
  try{
   const traktId=work.id.split(':')[1],path=`/${work.kind==='movie'?'movies':'shows'}/${traktId}`;
   const data=object((await ownerRead(ownerId,path,{extended:'full'})).data);
   const tmdbId=work.tmdbId || (object(data.ids).tmdb!=null?id(object(data.ids).tmdb):null);
   const images=object(data.images),posters=Array.isArray(images.poster)?images.poster:[];
   let chineseTitle:string|null=work.chineseTitle,description=work.description||string(data.overview)||null,poster=typeof posters[0]==='string'?posters[0]:'',runtime=typeof data.runtime==='number'&&data.runtime>0?data.runtime:null;
   if(!chineseTitle||!hasCjk(work.description)){
    try{const translations=(await ownerRead(ownerId,`${path}/translations/zh`)).data;if(Array.isArray(translations)){const t=object(translations.find(t=>object(t).country==='cn')||translations[0]);chineseTitle=string(t.title)||chineseTitle;description=string(t.overview)||description;}}catch(error){if(error instanceof TraktError&&[401,429].includes(error.status))throw error;}
   }
   let airedEpisodes=integer(data.aired_episodes);
   if(process.env.TMDB_READ_ACCESS_TOKEN&&tmdbId&&(!chineseTitle||(!work.posterPath&&!poster)||!hasCjk(description)||!runtime)){
    try{
     const response=await fetch(`https://api.themoviedb.org/3/${work.kind==='movie'?'movie':'tv'}/${encodeURIComponent(tmdbId)}?language=zh-CN`,{headers:{Authorization:`Bearer ${process.env.TMDB_READ_ACCESS_TOKEN}`},cache:'no-store',signal:AbortSignal.timeout(20000),redirect:'error'});
     if(response.ok){
      const tmdb=object(await response.json());
      const tmdbOverview=string(tmdb.overview).trim();
      chineseTitle=chineseTitle||string(tmdb.title)||string(tmdb.name)||null;
      if(tmdbOverview&&(!description||!hasCjk(description)))description=tmdbOverview;
      if(!work.posterPath&&!poster&&/^\/[a-zA-Z0-9_.-]+$/.test(string(tmdb.poster_path)))poster=`https://image.tmdb.org/t/p/w500${tmdb.poster_path}`;
      if(!runtime&&work.kind==='movie'&&typeof tmdb.runtime==='number'&&tmdb.runtime>0)runtime=tmdb.runtime;
      // Do not use total planned TMDB episode counts as an aired-progress denominator.
     }
    }catch(err){console.warn(`[metadata] ${new Date().toISOString()} tmdb fetch: ${safeError(err)}`);}
   }
   let posterPath=work.posterPath,posterDownloadFailed=false;
   if(!posterPath&&poster){
    try{posterPath=await cachePoster(poster);}
    catch(err){posterDownloadFailed=true;console.warn(`[metadata] ${new Date().toISOString()} poster fetch: ${safeError(err)}`);}
   }
   let nextMetadataAt:Date|null=new Date();
   if(posterDownloadFailed){
    const fails=(mediaPosterFailures.get(work.id)??0)+1;
    if(fails<3){
     setBounded(mediaPosterFailures,work.id,fails,2000);
     setBounded(mediaBackoff,work.id,Date.now()+3600000,10000);
     nextMetadataAt=work.metadataAt;
    }else{
     mediaPosterFailures.delete(work.id);
     mediaBackoff.delete(work.id);
    }
   }else{
    mediaPosterFailures.delete(work.id);
    mediaBackoff.delete(work.id);
   }
   // A transient translation/TMDB failure must not erase values obtained by an earlier refresh.
   const nextOriginalTitle=string(data.title)||work.originalTitle;
   const nextYear=integer(data.year)??work.year;
   const nextChineseTitle=chineseTitle??work.chineseTitle;
   const nextDescription=description??work.description;
   const nextRuntime=runtime??work.runtime;
   const nextRating=typeof data.rating==='number'&&Number(data.votes)>0?data.rating:work.rating;
   const nextAiredEpisodes=airedEpisodes??work.airedEpisodes;
   const archiveChanged=
    nextOriginalTitle!==work.originalTitle||
    nextYear!==work.year||
    nextChineseTitle!==work.chineseTitle||
    nextDescription!==work.description||
    nextRuntime!==work.runtime||
    nextRating!==work.rating||
    nextAiredEpisodes!==work.airedEpisodes||
    posterPath!==work.posterPath;
   await db.$transaction(async tx=>{
    await tx.media.update({where:{id:work.id},data:{originalTitle:nextOriginalTitle,year:nextYear,tmdbId,chineseTitle:nextChineseTitle,description:nextDescription,runtime:nextRuntime,rating:nextRating,airedEpisodes:nextAiredEpisodes,posterPath,metadataAt:nextMetadataAt}});
    if(archiveChanged){
     await tx.syncState.updateMany({
      where:{owner:{OR:[{events:{some:{mediaId:work.id}}},{ticketStubs:{some:{mediaId:work.id}}}]}},
      data:{dataVersion:{increment:1}},
     });
    }
   });
  }catch(error){
   if(error instanceof TraktError&&[401,429].includes(error.status))break;
   const is404=error instanceof TraktError&&error.status===404;
   // Back off failing items so broken/404 works do not permanently occupy the head of the queue.
   setBounded(mediaBackoff,work.id,Date.now()+(is404?24:1)*3600000,10000);
   if(is404){await db.media.update({where:{id:work.id},data:{metadataAt:work.kind==='movie'?new Date(Date.now()-29*86400000):new Date()}}).catch(()=>{});}
   console.warn(`[metadata] ${new Date().toISOString()} item skipped: ${safeError(error)}`);
  }
 }
 // Episode-specific runtime takes priority over a show's average runtime.
 const state=await db.syncState.findUnique({where:{ownerId}});
 const blockedEpisodeIds=activeBackoffIds(episodeBackoff,Date.now());
 const baseWhere={runtime:null,events:{some:{ownerId}},...(blockedEpisodeIds.length?{id:{notIn:blockedEpisodeIds}}:{})};
 let episodes=await db.episode.findMany({where:{...baseWhere,...(state?.metadataCursor?{id:{gt:state.metadataCursor}}:{})},orderBy:{id:'asc'},take:limit});
 if(!episodes.length&&state?.metadataCursor)episodes=await db.episode.findMany({where:baseWhere,orderBy:{id:'asc'},take:limit});
 for(const episode of episodes){
  let epData:{runtime:number;title:string|null}|null=null;
  try{
   const data=object((await ownerRead(ownerId,`/shows/${episode.showId.split(':')[1]}/seasons/${episode.season}/episodes/${episode.number}`,{extended:'full'})).data);
   if(typeof data.runtime==='number'&&data.runtime>0){
    epData={runtime:data.runtime,title:string(data.title)||episode.title};
    episodeBackoff.delete(episode.id);
   }else{
    // Trakt explicitly returned no positive runtime: cool down for 7 days instead of re-querying every 15 minutes.
    setBounded(episodeBackoff,episode.id,Date.now()+EPISODE_MISSING_RUNTIME_COOLDOWN_MS,10000);
   }
  }catch(error){
   if(error instanceof TraktError&&[401,429].includes(error.status))break;
   const is404=error instanceof TraktError&&error.status===404;
   setBounded(episodeBackoff,episode.id,Date.now()+(is404?24:1)*3600000,10000);
   console.warn(`[metadata] ${new Date().toISOString()} episode skipped: ${safeError(error)}`);
  }
  // Advance cursor atomically with any episode update so cache invalidation cannot drift on failure.
  await db.$transaction(async tx=>{
   const epArchiveChanged=!!epData&&epData.runtime!==episode.runtime;
   const epChanged=!!epData&&(epArchiveChanged||epData.title!==episode.title);
   if(epChanged&&epData){
    await tx.episode.update({where:{id:episode.id},data:epData});
   }
   await tx.syncState.upsert({where:{ownerId},create:{ownerId,metadataCursor:episode.id},update:{metadataCursor:episode.id}});
   if(epArchiveChanged){
    await tx.syncState.updateMany({
     where:{owner:{events:{some:{episodeId:episode.id}}}},
     data:{dataVersion:{increment:1}},
    });
   }
  });
 }
 }finally{
  activeMetadataOwners.delete(ownerId);
 }
}
