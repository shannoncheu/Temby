import { db } from './db';
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDir } from './files';
import { ownerRead } from './trakt';
import { object, string, integer, id } from './history';
import { allowedArtwork, cachePoster } from './metadata';
import { posterUrl } from './config';
import { encrypt } from './crypto';
import type { CatalogItem, EpisodeOption } from '../catalog-types';
export function numericId(value:unknown){const result=id(value);if(result==='0'||!Number.isSafeInteger(Number(result)))throw new Error('INVALID_INPUT');return result;}
export async function catalogItem(kind:'movie'|'show',raw:unknown):Promise<CatalogItem>{
 const item=object(raw),ids=object(item.ids),traktId=numericId(ids.trakt),key=`${kind}:${traktId}`;
 const cached=await db.media.findUnique({where:{id:key}});let posterPath=cached?.posterPath||null;
 // Refresh the file age so the artwork cleanup grace period restarts while this result may be drafted.
 if(posterPath&&/^[a-f0-9]{64}\.webp$/.test(posterPath)){const now=new Date();await utimes(join(dataDir(),'posters',posterPath),now,now).catch(()=>{});}
 const posters=object(item.images).poster;
 if(!posterPath&&Array.isArray(posters)&&typeof posters[0]==='string')try{posterPath=await cachePoster(posters[0]);}catch{}
 await db.$transaction(async tx => {
  const current = await tx.media.findUnique({ where: { id: key }, select: { posterPath: true } });
  if (!current) {
   await tx.media.create({
    data: {
     id: key,
     kind: kind === 'movie' ? 'movie' : 'episode',
     originalTitle: string(item.title) || '未知作品',
     year: integer(item.year),
     tmdbId: ids.tmdb == null ? null : id(ids.tmdb),
     runtime: integer(item.runtime),
     description: string(item.overview) || null,
     posterPath,
    },
   });
   return;
  }
  if (posterPath && current.posterPath !== posterPath) {
   await tx.media.update({ where: { id: key }, data: { posterPath } });
   await tx.syncState.updateMany({
    where: { owner: { OR: [{ events: { some: { mediaId: key } } }, { ticketStubs: { some: { mediaId: key } } }] } },
    data: { dataVersion: { increment: 1 } },
   });
  }
 });
 return {kind,id:traktId,title:cached?.chineseTitle||string(item.title)||'未知作品',year:integer(item.year),poster:posterUrl(key,posterPath)};
}
function searchPosterUrl(key:string,cachedPoster:string|null|undefined,raw:unknown){
 if(cachedPoster)return posterUrl(key,cachedPoster);
 const posters=object(object(raw).images).poster;
 const candidate=Array.isArray(posters)&&typeof posters[0]==='string'?posters[0]:'';
 if(!candidate)return '/poster-placeholder.svg';
 try{
  allowedArtwork(candidate);
  const token=encrypt(JSON.stringify({p:'catalog-poster',u:candidate,exp:Date.now()+30*60_000}));
  return `/api/poster?src=${encodeURIComponent(token)}`;
 }catch{return '/poster-placeholder.svg';}
}
const varietyGenres = new Set(['variety', 'reality', 'talk-show', 'game-show']);
export async function searchCatalog(ownerId:string,type:'all'|'movie'|'show'|'variety',query:string){
 if(query.trim().length<2||query.length>100)throw new Error('INVALID_INPUT');
 const kind=type==='variety'?'show':type;
 const path=kind==='all'?'movie,show':kind;
 const limit=type==='variety'?40:8;
 const data=(await ownerRead(ownerId,`/search/${path}`,{query:query.trim(),extended:'full',limit:String(limit),page:'1'})).data;
 if(!Array.isArray(data))throw new Error('CATALOG_UNAVAILABLE');
 const items=data.slice(0,limit).map(object).flatMap(row=>{
  const resultKind=row.type;
  if(resultKind!=='movie'&&resultKind!=='show')return [];
  if(kind!=='all'&&resultKind!==kind)return [];
  const genres=object(row.show).genres;
  const isVariety=resultKind==='show'&&Array.isArray(genres)&&genres.some(genre=>varietyGenres.has(genre));
  if(type==='variety'&&!isVariety)return [];
  return [{resultKind,raw:row[resultKind],isVariety}] as const;
 });
 const top=items.slice(0,8).map(({resultKind,raw,isVariety})=>{
  const item=object(raw),ids=object(item.ids),traktId=numericId(ids.trakt);
  return {resultKind,traktId,key:`${resultKind}:${traktId}`,item,isVariety};
 });
 const existing=top.length
  ?await db.media.findMany({where:{id:{in:top.map(x=>x.key)}},select:{id:true,chineseTitle:true,posterPath:true}})
  :[];
 const byKey=new Map(existing.map(m=>[m.id,m]));
 const now=new Date();
 await Promise.all(existing.map(m=>
  m.posterPath&&/^[a-f0-9]{64}\.webp$/.test(m.posterPath)
   ?utimes(join(dataDir(),'posters',m.posterPath),now,now).catch(()=>{})
   :Promise.resolve()
 ));
 return top.map(({resultKind,traktId,key,item,isVariety}):CatalogItem=>{
  const cached=byKey.get(key);
  return {
   kind:resultKind,
   id:traktId,
   title:cached?.chineseTitle||string(item.title)||'未知作品',
   year:integer(item.year),
   poster:searchPosterUrl(key,cached?.posterPath,item),
   isVariety,
  };
 });
}
export async function seasons(ownerId:string,showId:string){
 const data=(await ownerRead(ownerId,`/shows/${numericId(showId)}/seasons`)).data;
 if(!Array.isArray(data))throw new Error('CATALOG_UNAVAILABLE');
 return data.map(value=>{const s=object(value);return {number:integer(s.number),title:string(s.title)};}).filter(s=>s.number!==null&&s.number>=0);
}
export async function seasonEpisodes(ownerId:string,showId:string,season:number):Promise<EpisodeOption[]>{
 if(!Number.isInteger(season)||season<0||season>999)throw new Error('INVALID_INPUT');
 const data=(await ownerRead(ownerId,`/shows/${numericId(showId)}/seasons/${season}`,{extended:'full',translations:'zh'})).data;
 if(!Array.isArray(data))throw new Error('CATALOG_UNAVAILABLE');
 return data.map(value=>{const e=object(value);return {id:numericId(object(e.ids).trakt),season:integer(e.season)!,number:integer(e.number)!,title:string(e.title)||'未命名单集'};}).filter(e=>e.season===season&&e.number>=0);
}
