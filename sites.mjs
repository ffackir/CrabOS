import fs from 'node:fs/promises';
import path from 'node:path';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';

// Keep only combat markers, not log contents. Resume after the last complete line.
const files=new Map();
async function markers(file,size,mtimeMs,start) {
  let state=files.get(file);
  if (!state || state.start!==start || state.offset>size || (state.size===size && state.modified!==mtimeMs))
    state={start,offset:0,events:[]};
  if(state.offset<size){
    const stream=createReadStream(file,{start:state.offset,end:size-1});
    const lines=createInterface({input:stream,crlfDelay:Infinity});
    for await(const line of lines){
      if(!line.startsWith('[ '))continue;
      const warp=/Переход в варп-режим|Warp drive active|Warping to/i.test(line);
      if(!warp && (!line.includes('(combat)') || !line.includes('0xff00ffff') || !/Pith|Guristas/i.test(line)))continue;
      const mode=warp?'w':/Smartbomb/i.test(line)?'h':/Wasp|Vespa|Hornet|Ogre|Praetor|Berserker|Bouncer|Garde |Warden |Curator |Gecko/i.test(line)?'f':null;
      if(!mode)continue;
      const time=Date.parse(line.slice(2,21).replaceAll('.','-').replace(' ','T')+'Z');
      if(time>=start && (state.events.at(-1)?.time!==time || state.events.at(-1)?.mode!==mode))
        state.events.push({time,mode});
    }
    state.offset=size;
    state.size=size;
    state.modified=mtimeMs;
    files.set(file,state);
  }
  return state.events;
}

export function estimate(groups,until){
  const runs=[];
  for(const events of groups){
    const open={};
    function finish(mode,warped=false){
      const r=open[mode];
      if(!r)return;
      const min=mode==='h'?75:240;
      if(r.last-r.first>=min*1000 && r.hits>=10 && (warped || until-r.last>=(mode==='h'?60:100)*1000))
        runs.push(r);
      delete open[mode];
    }
    for(const {time,mode} of events){
      if(time>until)continue;
      if(mode==='w'){finish('h',true);finish('f',true);continue;}
      if(open[mode] && time-open[mode].last>(mode==='h'?60:100)*1000)finish(mode);
      const r=open[mode]??={first:time,last:time,hits:0,mode};
      r.last=time;r.hits++;
    }
    finish('h');finish('f');
  }
  // Several smartbomb pilots hit the same wave. Independent drone pilots run separate sites.
  const fleet=[];
  for(const r of runs.filter(x=>x.mode==='h').sort((a,b)=>a.first-b.first)){
    const prev=fleet.at(-1);
    if(prev && r.first<=prev.last)prev.last=Math.max(prev.last,r.last);
    else fleet.push(r);
  }
  return {h:fleet.length,f:runs.filter(x=>x.mode==='f').length};
}

let busy=false, latest={},lastRead=0,key='';
export function siteStats(config,ids,remaining){
  const {start,end,sites={}}=config;
  const current=JSON.stringify([start,end,ids]);
  if(key!==current){key=current;latest={};lastRead=0;files.clear();}
  const folder=path.join(process.env.CRABOS_DOCUMENTS || path.join(process.env.USERPROFILE||'','Documents'),'EVE','logs','Gamelogs');
  if(start && !busy && Date.now()-lastRead>15000){
    busy=true;
    (async()=>{
      const groups=new Map();
      for(const name of (await fs.readdir(folder)).sort()){
        const id=/^\d{8}_\d{6}_(\d+)\.txt$/i.exec(name)?.[1];
        if(!id || !ids.includes(id))continue;
        const file=path.join(folder,name);
        const {size,mtimeMs}=await fs.stat(file);
        if(mtimeMs<start)continue;
        if(!groups.has(id))groups.set(id,[]);
        for(const e of await markers(file,size,mtimeMs,start))groups.get(id).push(e);
      }
      if(key===current)latest=groups.size?estimate(groups.values(),end||Date.now()):{missing:true};
    })().catch(()=>{if(key===current)latest={missing:true};}).finally(()=>{busy=false;lastRead=key===current?Date.now():0;});
  }
  const result={missing:!!latest.missing,auto:sites.auto!==false};
  for(const [k,base] of [['h',19],['f',9]]){
    const rate=Number(sites[k]?.rate);
    const price=rate>=0.01 && rate<=10000?rate:base;
    const delta=Number(sites[k]?.delta)||0;
    const auto=sites.auto===false?0:latest[k];
    result[k]={count:!start || (auto==null && !delta)?null:Math.max(0,(auto??0)+Math.trunc(delta)),
      need:remaining==null?null:Math.ceil(remaining/(price*1e6)),rate:price};
  }
  return result;
}
