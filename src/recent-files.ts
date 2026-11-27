import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {FD,HOME,INDEX_DIR,scopePaths,scanExcludes,track,type EngineOpts} from './engine';
import {cachedFileProperties,recentJournalPaths,recentPreparedPaths} from './path-search';

export type RecentFile={path:string;mtime:number;size:number;dir:0};
export type RecentCandidates={rows:RecentFile[];removed:string[];spotlight:number;fallback:number};
declare const Bun:{Glob:new(pattern:string)=>{match(value:string):boolean}};
const LOOKBACK_MS=2*3600_000,RESULT_LIMIT=128;
const cache=new Map<string,{at:number;job:Promise<RecentCandidates>}>();
const below=(p:string,root:string)=>p===root||p.startsWith(root==='/'?'/':root+'/');
const local=(p:string)=>!['/Volumes','/net',path.join(HOME,'Library/CloudStorage'),INDEX_DIR].some(r=>below(p,r));
function nulOutput(file:string,args:string[],timeout:number):Promise<string[]> {
  return new Promise(resolve=>{
    try{track(execFile(file,args,{timeout,maxBuffer:256*1024,encoding:'buffer',killSignal:'SIGKILL'},(_e,buffer)=>{
      // Only complete records are trusted if the subprocess hit its limit.
      resolve(buffer.toString('utf8').split('\0').slice(0,-1));
    }));}catch{resolve([]);}
  });
}

function shallowNames(folder:string):string[]{
  try{
    if(fs.realpathSync(folder)!==folder)return [];
    const dir=fs.opendirSync(folder),files:string[]=[];
    try{
      const end=performance.now()+35;
      for(let i=0;i<4096&&performance.now()<end;i++){
        const entry=dir.readSync();if(!entry)break;
        if(entry.isFile())files.push(entry.name);
      }
    }finally{dir.closeSync();}
    // Dated captures/exports are frequent and avoid selecting only the oldest
    // entries in a large folder. A short listing is checked in full.
    return files.sort().reverse().slice(0,36).map(f=>path.join(folder,f));
  }catch{return [];}
}

const spotlightPaths=(roots:string[])=>process.platform==='darwin'?nulOutput('/usr/bin/mdfind',[
  '-0',...(roots.length===1&&roots[0]!=='/'?['-onlyin',roots[0]]:[]),
  'kMDItemFSContentChangeDate >= $time.now(-7200)',
],550):Promise.resolve([]);
export async function collectRecent(index:string,opts:EngineOpts,spotlightQuery=spotlightPaths):Promise<RecentCandidates>{
  const roots=scopePaths(index,opts),rules=scanExcludes(index,opts).map(glob=>glob.startsWith('/')?{absolute:glob.slice(1)}:{pattern:new Bun.Glob(glob)});
  const allowed=(p:string)=>{
    if(!path.isAbsolute(p)||p!==path.normalize(p)||!local(p))return false;
    return roots.some(root=>{
      if(!below(p,root)||p===root)return false;
      const rel=path.relative(root,p),parts=rel.split('/');
      return (opts.includeHidden||!parts.some(x=>x.startsWith('.')))&&!rules.some(r=>
        r.absolute!==undefined?rel===r.absolute||rel.startsWith(r.absolute+'/'):r.pattern!.match(rel)||parts.some(x=>r.pattern!.match(x)));
    });
  };
  // Query the operating system's existing metadata only. Never enable
  // Spotlight indexing or run the query on the typing-preview path.
  const spotlight=await spotlightQuery(roots);
  const spotlightSet=new Set(spotlight.filter(allowed).slice(0,256));
  const common=['Pictures','Downloads','Desktop','Documents','Movies'].map(s=>path.join(HOME,s));
  const folders=[...new Set([...common,...roots])].filter(p=>p!=='/'&&local(p)&&roots.some(r=>below(p,r))).slice(0,6);
  // Spotlight may be disabled. Only these shallow working folders (or a
  // configured scope root) get a small read-only metadata fallback.
  const loose=spotlightSet.size<16?folders.flatMap(shallowNames).filter(allowed):[];
  const cached=recentPreparedPaths(index).filter(allowed);
  let journal:{present:string[];removed:string[]}={present:[],removed:[]};
  try{journal=recentJournalPaths(index);}catch{/* A busy journal does not block the search. */}
  const candidates=[...new Set([...cached,...journal.present.filter(allowed),...spotlightSet,...loose])];
  const removed=new Set<string>();
  for(const p of journal.removed.filter(allowed).slice(0,64)){
    try{fs.lstatSync(p);}catch(e){if(['ENOENT','ENOTDIR'].includes(e.code))removed.add(p);}
  }
  const rows:RecentFile[]=[],verifyParents=new Map<string,RecentFile[]>();
  const threshold=Date.now()-LOOKBACK_MS,deadline=performance.now()+140;
  for(const p of candidates.slice(0,512)){
    if(performance.now()>=deadline)break;
    try{
      const stat=fs.lstatSync(p);if(!stat.isFile()||stat.mtimeMs<threshold)continue;
      const prop=cachedFileProperties(index,p);
      if(prop?.mtime===stat.mtimeMs&&prop.size===stat.size)continue;
      const row:RecentFile={path:p,mtime:stat.mtimeMs,size:stat.size,dir:0};
      if(opts.includeIgnored||prop){rows.push(row);continue;}
      // fd checks inherited ignore rules for previously unseen files. One
      // bounded, non-recursive validation across at most eight parents.
      const parent=path.dirname(p);
      if(!verifyParents.has(parent)&&verifyParents.size>=8)continue;
      const list=verifyParents.get(parent)??[];list.push(row);verifyParents.set(parent,list);
    }catch{/* missing, inaccessible or outside the bounded local check */}
  }
  if(verifyParents.size){
    const verified=new Set(await nulOutput(FD,[
      '--absolute-path','--color=never','--print0','--threads','1','--max-depth','1','--max-results','4000',
      ...(opts.includeHidden?['--hidden']:[]),...scanExcludes(index,opts).flatMap(e=>['--exclude',e]),
      '--','',...verifyParents.keys(),
    ],650));
    for(const list of verifyParents.values())for(const row of list)if(verified.has(row.path))rows.push(row);
  }
  const selected=rows.sort((a,b)=>b.mtime-a.mtime||(a.path<b.path?-1:1)).slice(0,RESULT_LIMIT);
  const spot=selected.filter(x=>spotlightSet.has(x.path)).length;
  return {rows:selected,removed:[...removed],spotlight:spot,fallback:selected.length-spot};
}

export async function newestCandidates(index:string,opts:EngineOpts,first:boolean):Promise<RecentCandidates|undefined>{
  const key=JSON.stringify([index,opts]),prior=cache.get(key);
  if(prior&&(!first||performance.now()-prior.at<15_000))return prior.job;
  if(!first)return;
  if(cache.size>=8)cache.delete(cache.keys().next().value!);
  const job=collectRecent(index,opts);
  cache.set(key,{at:performance.now(),job});
  return job;
}
