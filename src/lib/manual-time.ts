export function minuteIso(value:string){const date=new Date(value);if(!Number.isFinite(date.getTime()))throw new Error('INVALID_TIME');date.setUTCSeconds(0,0);return date.toISOString();}
export function parseFirstAiredMinute(firstAired:unknown):string|null{
 if(typeof firstAired!=='string'||!firstAired.trim())return null;
 const aired=Date.parse(firstAired);
 if(!Number.isFinite(aired))return null;
 return minuteIso(new Date(aired).toISOString());
}
export function releasedMinuteIso(firstAired:unknown,now=Date.now()):string|null{
 if(typeof firstAired!=='string'||!firstAired.trim())return null;
 const aired=Date.parse(firstAired);
 if(!Number.isFinite(aired)||aired>now)return null;
 return minuteIso(new Date(aired).toISOString());
}
export function localMinute(iso:string,timezone:string){
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(iso));
 const get=(key:string)=>parts.find(p=>p.type===key)!.value;
 return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}
export function watchedUtc(local:string,timezone:string,now=Date.now()){
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)||local.slice(0,4)<'1900')throw new Error('INVALID_TIME');
 const center=Date.parse(local+':00Z');if(!Number.isFinite(center)||new Date(center).toISOString().slice(0,16)!==local)throw new Error('INVALID_TIME');
 try{new Intl.DateTimeFormat('en',{timeZone:timezone}).format();}catch{throw new Error('INVALID_TIMEZONE');}
 const offsets=new Set<number>();
 for(const hours of [-36,-12,0,12,36]){const probe=center+hours*3600000;offsets.add(Date.parse(localMinute(new Date(probe).toISOString(),timezone)+':00Z')-probe);}
 const matches=[...offsets].map(offset=>center-offset).filter(value=>localMinute(new Date(value).toISOString(),timezone)===local);
 if(!matches.length)throw new Error('NONEXISTENT_LOCAL_TIME');
 if(matches.length!==1)throw new Error('AMBIGUOUS_LOCAL_TIME');
 if(matches[0]>now+60000)throw new Error('FUTURE_TIME');
 return new Date(matches[0]).toISOString();
}

/** Converts a YYYY-MM-DD release date to local 00:00 in timezone as UTC ISO, rejecting future dates. */
export function localDateMidnightUtc(dateStr:string,timezone:string,now=Date.now()):string{
 if(!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)||dateStr.slice(0,4)<'1900')throw new Error('RELEASE_DATE_UNAVAILABLE');
 const probeUtc=new Date(dateStr+'T00:00:00.000Z');
 if(!Number.isFinite(probeUtc.getTime())||probeUtc.toISOString().slice(0,10)!==dateStr)throw new Error('RELEASE_DATE_UNAVAILABLE');
 try{new Intl.DateTimeFormat('en',{timeZone:timezone}).format();}catch{throw new Error('INVALID_TIMEZONE');}
 const localZero=dateStr+'T00:00';
 const center=probeUtc.getTime();
 const offsets=new Set<number>();
 for(const hours of [-36,-12,0,12,36]){
  const probe=center+hours*3600000;
  offsets.add(Date.parse(localMinute(new Date(probe).toISOString(),timezone)+':00Z')-probe);
 }
 const matches=[...offsets].map(offset=>center-offset).filter(value=>localMinute(new Date(value).toISOString(),timezone)===localZero);
 let instant:number;
 if(matches.length>0){
  instant=Math.min(...matches);
 }else{
  // Spring-forward DST can skip 00:00 locally: find the earliest valid local minute on dateStr.
  const baseStart=center-Math.max(...offsets);
  let found:number|null=null;
  for(let m=0;m<=180;m++){
   const candidate=baseStart+m*60000;
   if(localMinute(new Date(candidate).toISOString(),timezone).startsWith(dateStr+'T')){
    found=candidate;
    break;
   }
  }
  if(found===null)throw new Error('RELEASE_DATE_UNAVAILABLE');
  instant=found;
 }
 if(instant>now)throw new Error('RELEASE_DATE_UNAVAILABLE');
 return new Date(instant).toISOString();
}
