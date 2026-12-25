import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { db } from '@/lib/server/db';
import { apiFailure, requireSession } from '@/lib/server/session';
import { dataDir } from '@/lib/server/files';
import { decrypt } from '@/lib/server/crypto';
import { allowedArtwork, cachePoster } from '@/lib/server/metadata';
import { IMMUTABLE_PRIVATE, REVALIDATE_PRIVATE, appUrl, posterVersion } from '@/lib/server/config';
export async function GET(request:Request){try{
 await requireSession(request);const params=new URL(request.url).searchParams,src=params.get('src')||'';
 if(src){
  let payload:{p?:unknown;u?:unknown;exp?:unknown};
  try{payload=JSON.parse(decrypt(src)) as {p?:unknown;u?:unknown;exp?:unknown};}catch{return new Response(null,{status:404});}
  if(payload.p!=='catalog-poster'||typeof payload.u!=='string'||typeof payload.exp!=='number'||payload.exp<Date.now())return new Response(null,{status:404});
  try{allowedArtwork(payload.u);}catch{return new Response(null,{status:404});}
  let fileName:string;
  try{fileName=await cachePoster(payload.u);}catch{return NextResponse.redirect(new URL('/poster-placeholder.svg',appUrl()),{headers:{'Cache-Control':'private, no-store'}});}
  if(!/^[a-f0-9]{64}\.webp$/.test(fileName))return new Response(null,{status:404});
  try{const bytes=await readFile(join(dataDir(),'posters',fileName));return new Response(bytes,{headers:{'Content-Type':'image/webp','Cache-Control':'private, max-age=86400','X-Content-Type-Options':'nosniff'}});}
  catch(err){if(err&&typeof err==='object'&&'code' in err&&err.code==='ENOENT')return NextResponse.redirect(new URL('/poster-placeholder.svg',appUrl()),{headers:{'Cache-Control':'private, no-store'}});throw err;}
 }
 const id=params.get('id')||'',version=params.get('v')||'';
 const media=await db.media.findFirst({where:{id},select:{posterPath:true}});
 if(!media?.posterPath||!/^[a-f0-9]{64}\.webp$/.test(media.posterPath))return new Response(null,{status:404});
 // Versioned URLs point at a content-addressed file and can be cached by the browser for a year.
 const cache=version&&version===posterVersion(media.posterPath)?IMMUTABLE_PRIVATE:REVALIDATE_PRIVATE;
 try{const bytes=await readFile(join(dataDir(),'posters',media.posterPath));return new Response(bytes,{headers:{'Content-Type':'image/webp','Cache-Control':cache,'X-Content-Type-Options':'nosniff'}});}
 catch(err){if(err&&typeof err==='object'&&'code' in err&&err.code==='ENOENT')return new Response(null,{status:404});throw err;}
}catch(error){return apiFailure(error);}}
