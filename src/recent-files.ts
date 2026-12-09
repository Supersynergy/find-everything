import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {FD,HOME,INDEX_DIR,scopePaths,scanExcludes,track,type EngineOpts} from './engine';
import {cachedFileProperties,newestPreparedMtime,recentJournalPaths,recentPreparedPaths} from './path-search';

export type RecentFile={path:string;mtime:number;size:number;dir:0};
export type RecentCandidates={rows:RecentFile[];removed:string[];spotlight:number;fallback:number};
declare const Bun:{Glob:new(pattern:string)=>{match(value:string):boolean}};
const MIN_LOOKBACK_MS=2*3600_000,MAX_LOOKBACK_MS=14*86400_000,RESULT_LIMIT=256;
const cache=new Map<string,{at:number;job:Promise<RecentCandidates>}>();
let spotlightDisabledUntil=0;
const below=(p:string,root:string)=>p===root||p.startsWith(root==='/'?'/':root+'/');
const local=(p:string)=>!['/Volumes','/net',path.join(HOME,'Library/CloudStorage'),INDEX_DIR].some(r=>below(p,r));
function nulOutput(file:string,args:string[],timeout:number):Promise<string[]> {
  return new Promise(resolve=>{
    try{track(execFile(file,args,{timeout,maxBuffer:512*1024,encoding:'buffer',killSignal:'SIGKILL'},(_e,buffer)=>{
      // Only complete records are trusted if the subprocess hit its limit.
      resolve(buffer.toString('utf8').split('\0').slice(0,-1));
    }));}catch{resolve([]);}
  });
}

/** Walk a bounded set of working folders by actual modification time so newly
 *  created/edited files across multi-day index gaps appear in true recency order
 *  without writing to disk or scanning the full filesystem. */
function collectFolderRecents(
  folder:string,
  threshold:number,
  allowed:(p:string)=>boolean,
  deadline:number,
  maxDepth:number,
  out:{path:string;mtime:number;size:number}[]
):void {
  if(performance.now()>=deadline)return;
  let real:string;
  try{real=fs.realpathSync(folder);}catch{return;}
  if(real!==folder)return;
  let dir:fs.Dir;
  try{dir=fs.opendirSync(folder);}catch{return;}
  const subdirs:{path:string;mtime:number}[]=[];
  try{
    for(let i=0;i<2048&&performance.now()<deadline;i++){
      const entry=dir.readSync();if(!entry)break;
      const full=path.join(folder,entry.name);
      if(!allowed(full))continue;
      if(entry.isFile()){
        try{
          const st=fs.lstatSync(full);
          if(st.isFile()&&st.mtimeMs>=threshold)out.push({path:full,mtime:st.mtimeMs,size:st.size});
        }catch{/* vanish/perm */}
      }else if(maxDepth>0&&entry.isDirectory()){
        try{
          const st=fs.lstatSync(full);
          if(st.isDirectory()&&!st.isSymbolicLink())subdirs.push({path:full,mtime:st.mtimeMs});
        }catch{/* vanish/perm */}
      }
    }
  }catch{/* directory unreadable */}finally{try{dir.closeSync();}catch{}}
  if(maxDepth>0&&subdirs.length&&performance.now()<deadline){
    // Prioritize directories modified during the gap; check a few newest even if
    // only a deeper file changed inside a nested project folder.
    subdirs.sort((a,b)=>b.mtime-a.mtime);
    const active=subdirs.filter(d=>d.mtime>=threshold).slice(0,14);
    const extra=active.length<6?subdirs.filter(d=>d.mtime<threshold).slice(0,6-active.length):[];
    for(const sub of [...active,...extra]){
      if(performance.now()>=deadline)break;
      collectFolderRecents(sub.path,threshold,allowed,deadline,maxDepth-1,out);
    }
  }
}

const spotlightPaths=async(roots:string[],lookbackSeconds:number):Promise<string[]>=>{
  if(process.platform!=='darwin'||Date.now()<spotlightDisabledUntil)return [];
  const started=performance.now();
  const hits=await nulOutput('/usr/bin/mdfind',[
    '-0',...(roots.length===1&&roots[0]!=='/'?['-onlyin',roots[0]]:[]),
    `kMDItemFSContentChangeDate >= $time.now(-${Math.max(7200,Math.min(14*86400,Math.ceil(lookbackSeconds)))})`,
  ],500);
  // If Spotlight is disabled on this Mac, a root query returns 0 hits after
  // stalling. Skip repeated 500ms timeouts for 10 minutes.
  if(hits.length===0&&roots.includes('/')&&performance.now()-started>=150){
    spotlightDisabledUntil=Date.now()+10*60_000;
  }
  return hits;
};

export async function collectRecent(
  index:string,
  opts:EngineOpts,
  spotlightQuery?:(roots:string[],lookbackSeconds:number)=>Promise<string[]>
):Promise<RecentCandidates>{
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
  // Dynamically bridge the gap from the newest indexed mtime up to now (bounded
  // to [2h, 14d]) so sort:new has no multi-day cliffs when the index is older.
  const now=Date.now();
  const indexedMax=newestPreparedMtime(index);
  const gapMs=indexedMax!==null&&indexedMax<now?now-indexedMax:MIN_LOOKBACK_MS;
  const lookbackMs=Math.min(MAX_LOOKBACK_MS,Math.max(MIN_LOOKBACK_MS,gapMs));
  const threshold=now-lookbackMs;

  // Query the operating system's existing metadata only. Never enable
  // Spotlight indexing or run the query on the typing-preview path.
  const queryFn=spotlightQuery??spotlightPaths;
  const spotlight=await queryFn(roots,Math.ceil(lookbackMs/1000));
  const spotlightSet=new Set(spotlight.filter(allowed).slice(0,512));

  const common=['Desktop','Downloads','Documents','Pictures','Movies','BASE/docs','BASE/projects','BASE'].map(s=>path.join(HOME,s));
  const folders=[...new Set([...roots.filter(p=>p!=='/'&&p!==HOME),...common])].filter(p=>p!=='/'&&local(p)&&roots.some(r=>below(p,r))).slice(0,10);

  // When Spotlight is disabled or sparse, inspect working folders by real mtime
  // within a tight read-only wall-time budget (no disk writes).
  const walked:{path:string;mtime:number;size:number}[]=[];
  if(spotlightSet.size<32){
    const walkDeadline=performance.now()+110;
    for(const folder of folders){
      if(performance.now()>=walkDeadline)break;
      const depth=folder.endsWith('/projects')||folder.endsWith('/Documents')||folder.endsWith('/Downloads')?2:1;
      collectFolderRecents(folder,threshold,allowed,walkDeadline,depth,walked);
    }
    walked.sort((a,b)=>b.mtime-a.mtime);
  }
  const walkedMap=new Map<string,{mtime:number;size:number}>();
  for(const item of walked.slice(0,384))if(!walkedMap.has(item.path))walkedMap.set(item.path,{mtime:item.mtime,size:item.size});

  const cached=recentPreparedPaths(index).filter(allowed);
  let journal:{present:string[];removed:string[]}={present:[],removed:[]};
  try{journal=recentJournalPaths(index);}catch{/* A busy journal does not block the search. */}
  const candidates=[...new Set([...walkedMap.keys(),...spotlightSet,...journal.present.filter(allowed),...cached])];
  const removed=new Set<string>();
  for(const p of journal.removed.filter(allowed).slice(0,64)){
    try{fs.lstatSync(p);}catch(e){if(['ENOENT','ENOTDIR'].includes(e.code))removed.add(p);}
  }
  const rows:RecentFile[]=[],verifyParents=new Map<string,RecentFile[]>();
  const deadline=performance.now()+160;
  for(const p of candidates.slice(0,768)){
    if(performance.now()>=deadline)break;
    try{
      let mtime:number,size:number;
      const pre=walkedMap.get(p);
      if(pre){mtime=pre.mtime;size=pre.size;}
      else{
        const stat=fs.lstatSync(p);if(!stat.isFile())continue;
        mtime=stat.mtimeMs;size=stat.size;
      }
      if(mtime<threshold)continue;
      const prop=cachedFileProperties(index,p);
      if(prop?.mtime===mtime&&prop.size===size)continue;
      const row:RecentFile={path:p,mtime,size,dir:0};
      if(opts.includeIgnored||prop){rows.push(row);continue;}
      // fd checks inherited ignore rules for previously unseen files. One
      // bounded, non-recursive validation across up to 24 active parents.
      const parent=path.dirname(p);
      if(!verifyParents.has(parent)&&verifyParents.size>=24)continue;
      const list=verifyParents.get(parent)??[];list.push(row);verifyParents.set(parent,list);
    }catch{/* missing, inaccessible or outside the bounded local check */}
  }
  if(verifyParents.size){
    const verified=new Set(await nulOutput(FD,[
      '--absolute-path','--color=never','--print0','--threads','1','--max-depth','1','--max-results','8000',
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
