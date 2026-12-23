import * as fs from 'node:fs';
import * as os from 'node:os';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {Database} from 'bun:sqlite';
import {acquireLock,listExclusions} from './catalog';
import {FD,INDEX_DIR,indexStatus,track} from './engine';
import {baseStamp,openLive} from './delta';
import {cachedFileProperties,creationUpdater,newestPreparedMtime,searchIndexPath,syncSearch} from './path-search';
import {contentRoots} from './scan-plan';
import {readCreatedMs} from './creation-time';

/** Resolve the smart automatic lookback window from the newest indexed mtime (or snapshot date) up to now. */
export function autoCatchUpWindowSeconds(name:string,indexedAt?:string|null):number {
  const now=Date.now();
  const maxMtime=newestPreparedMtime(name);
  const anchor=maxMtime??(indexedAt?Date.parse(indexedAt):NaN);
  if(!Number.isFinite(anchor)||anchor>=now)return 2*86400;
  // Add a 10-minute safety overlap and clamp to [1 hour, 30 days].
  const gapSeconds=Math.ceil((now-anchor)/1000)+600;
  return Math.max(3600,Math.min(30*86400,gapSeconds));
}

const AUTO_ROOT_CACHE_EXCLUDES=[
  '.git','.svn','.hg','node_modules','.Trash','.DS_Store',
  '__pycache__','.pytest_cache','.mypy_cache','.ruff_cache',
  '.cache','.npm','.npx','.bun','.yarn','.pnpm-store',
  '.cargo','.cargo-target','.rustup','.pub-cache','.dartServer',
  '.gem','.gradle','.m2','.cocoapods','Pods','DerivedData',
  '.venv','venv','.tox','target','.build','.next','.nuxt','.turbo',
  'dist','build','coverage',
  'cache/pnpm','cache/uv','go/pkg/mod','Library/Caches',
  'private/var','private/tmp','System/Volumes',
  '*.photoslibrary','*.musiclibrary',
];

// The rescan's priority folders, without Home and Library: the places changes matter most.
function smartRootTargets():string[] {
  return contentRoots().filter(p=>{try{return fs.statSync(p).isDirectory();}catch{return false;}});
}

type CatchUpState={version:1;roots:Record<string,{from:number;attempted:number}>};
const catchUpStatePath=(name:string)=>path.join(INDEX_DIR,`catch-up-${name}.json`);
function readCatchUpState(name:string):CatchUpState {
  try{
    const value=JSON.parse(fs.readFileSync(catchUpStatePath(name),'utf8'));
    if(value?.version===1&&value.roots&&typeof value.roots==='object'&&Object.values(value.roots).every((r:any)=>Number.isFinite(r?.from)&&Number.isFinite(r?.attempted)))return value;
  }catch{/* missing or unreadable: start fresh */}
  return {version:1,roots:{}};
}
function writeCatchUpState(name:string,state:CatchUpState){
  const file=catchUpStatePath(name),body=JSON.stringify(state);
  if(!Object.keys(state.roots).length){fs.rmSync(file,{force:true});return;}
  try{if(fs.readFileSync(file,'utf8')===body)return;}catch{/* write below */}
  const temporary=`${file}.${process.pid}.tmp`;
  try{fs.writeFileSync(temporary,body,{mode:0o600});fs.renameSync(temporary,file);}finally{fs.rmSync(temporary,{force:true});}
}

/** Dropped or missed filesystem events leave files that the live journal never saw. This lists what
 * changed within a window using the scope's own scan rules, records those paths as present in the
 * journal, and syncs them directly into the fast lookup without a full rescan.
 * With budgetMs, each root is listed separately until the budget runs out; unfinished roots keep
 * their original window and are resumed by the next run, least recently attempted first. */
export async function catchUpRecent(name:string,windowSeconds:number,roots:string[]=[],maxPaths=400_000,signal?:AbortSignal,budgetMs=0){
  const scope=indexStatus().find(s=>s.name===name);
  if(!scope?.exists)throw new Error(`No saved index ${name}; create it first`);
  const isAuto=windowSeconds===0;
  const effectiveWindow=isAuto?autoCatchUpWindowSeconds(name,scope.indexedAt):windowSeconds;
  if(!Number.isFinite(effectiveWindow)||effectiveWindow<60||effectiveWindow>90*86400)throw new Error('Window must be 1 minute to 90 days');
  const autoSmartRoot=isAuto&&!roots.length&&scope.paths.includes('/');
  const args=['--absolute-path','--color=never','--print0','--threads',autoSmartRoot?'4':'2'];
  if(scope.options.includeHidden)args.push('--hidden');
  if(scope.options.includeIgnored&&!autoSmartRoot)args.push('--no-ignore');
  for(const e of scope.exclusions)args.push('--exclude',e);
  if(autoSmartRoot){
    for(const e of AUTO_ROOT_CACHE_EXCLUDES)args.push('--exclude',e);
    args.push('--max-depth','6');
  }
  const below=(p:string,r:string)=>p===r||p.startsWith(r.endsWith('/')?r:r+'/');
  const chosen=roots.length
    ? roots.map(r=>path.resolve(r.startsWith('~/')?path.join(os.homedir(),r.slice(2)):r))
    : (autoSmartRoot?(smartRootTargets().length?smartRootTargets():scope.paths):scope.paths);
  for(const r of chosen)if(!scope.paths.some(s=>below(r,s)))throw new Error(`${r} is outside the ${name} index roots`);
  const stamp=baseStamp(name);
  // Zero-wear guarantee: do not open or write live.sqlite until at least one changed path is actually discovered.
  let db:Database|undefined;
  let upsert:ReturnType<Database['query']>|undefined;
  const ensureDb=()=>{
    if(db)return;
    db=openLive();
    db.exec('PRAGMA busy_timeout=10000');
    const existingState=db.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(name,stamp);
    if(!existingState){
      db.query('INSERT INTO scopes(name,stamp,revision,pid) VALUES (?,?,0,?) ON CONFLICT(name) DO UPDATE SET stamp=excluded.stamp,revision=0,pid=excluded.pid').run(name,stamp,process.pid);
    }
    upsert=db.query('INSERT INTO changes VALUES (?,?,1,0,?) ON CONFLICT(scope,path) DO UPDATE SET present=1,revision=excluded.revision');
  };
  const started=performance.now(),now=Date.now();let listed=0,recorded=0,skippedUnchanged=0,truncated=false,batch:string[]=[];
  const hasPrepared=fs.existsSync(searchIndexPath(name));
  const flush=()=>{
    if(!batch.length)return;
    ensureDb();
    const paths=batch;batch=[];
    // One immediate transaction per batch: the watcher also advances scopes.revision.
    db!.exec('BEGIN IMMEDIATE');
    try{
      const row=db!.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(name,stamp);
      if(!row)throw new Error('The snapshot changed during catch-up');
      const revision=row.revision+1;let added=0;
      for(const p of paths){upsert!.run(name,p,revision);added++;}
      db!.query('UPDATE scopes SET revision=?,lastChange=? WHERE name=?').run(revision,new Date().toISOString(),name);
      db!.exec('COMMIT');recorded+=added;
    }catch(e){try{db!.exec('ROLLBACK');}catch{}throw e;}
  };
  const budgeted=budgetMs>0,state=budgeted?readCatchUpState(name):undefined;
  // Listing gets most of the budget; syncing the fast lookup and document text get the rest.
  const walkDeadline=budgeted?started+budgetMs*0.6:Infinity,defaultFrom=now-effectiveWindow*1000;
  const rawSteps=budgeted
    ? chosen.map(r=>({roots:[r],from:Math.min(defaultFrom,state!.roots[r]?.from??defaultFrom),attempted:state!.roots[r]?.attempted??0})).sort((a,b)=>a.attempted-b.attempted)
    : [{roots:chosen,from:defaultFrom,attempted:0}];
  const steps=budgeted&&autoSmartRoot&&rawSteps.length>1&&rawSteps.every(s=>s.from===rawSteps[0].from)
    ? [{roots:chosen,from:rawSteps[0].from,attempted:0}]
    : rawSteps;
  const unfinished:{root:string;from:number}[]=[];
  try{
    for(const step of steps){
      if(truncated||signal?.aborted||performance.now()>=walkDeadline){for(const root of step.roots)unfinished.push({root,from:step.from});continue;}
      const window=Math.max(60,Math.min(90*86400,Math.ceil((now-step.from)/1000)));
      const child=track(spawn(FD,[...args,'--changed-within',`${window}s`,'',...step.roots],{stdio:['ignore','pipe','ignore']}));
      let timedOut=false;
      const kill=()=>child.kill('SIGKILL');signal?.addEventListener('abort',kill,{once:true});
      const timer=budgeted?setTimeout(()=>{timedOut=true;kill();},Math.max(0,walkDeadline-performance.now())):undefined;
      try{
        let rest='';
        for await(const chunk of child.stdout!){
          rest+=chunk.toString('utf8');
          const parts=rest.split('\0');rest=parts.pop()!;
          for(const raw of parts){
            if(!raw)continue;
            listed++;
            if(listed>maxPaths){
              kill();
              if(isAuto){truncated=true;break;}
              throw new Error(`More than ${maxPaths} changed paths; narrow the window or choose folders with --under`);
            }
            if(hasPrepared){
              const normalized=raw.replace(/\/+$/,'')||'/';
              try{
                const prop=cachedFileProperties(name,normalized);
                if(prop&&prop.mtime!==null&&prop.size!==null){
                  const ls=fs.lstatSync(normalized);
                  const st=ls.isSymbolicLink()?fs.statSync(normalized):ls;
                  if(prop.mtime===st.mtimeMs&&prop.size===st.size&&prop.dir===Number(st.isDirectory())){
                    skippedUnchanged++;
                    continue;
                  }
                }
              }catch{/* missing, unreadable, or busy lookup: fall through to journal */}
            }
            batch.push(raw);
            if(batch.length>=2000)flush();
          }
          if(truncated)break;
          if(signal?.aborted)throw new Error('Catch-up canceled');
        }
      }finally{clearTimeout(timer);signal?.removeEventListener('abort',kill);kill();}
      if(timedOut||truncated)for(const root of step.roots)unfinished.push({root,from:step.from});
    }
    flush();
  }finally{db?.close();}
  if(state){
    const next:CatchUpState={version:1,roots:{}};
    for(const {root,from} of unfinished)next.roots[root]={from,attempted:now};
    writeCatchUpState(name,next);
  }

  // Apply the newly caught-up paths + fresh size/mtime directly into search-<name>.sqlite
  // without forcing a full rebuild.
  let synced=false,remainingBehind=0;
  if(recorded>0&&fs.existsSync(searchIndexPath(name))){
    const syncBudget=budgeted?Math.max(5000,Math.min(90_000,budgetMs-(performance.now()-started)-5000)):90_000;
    // The paths are already journaled; if another job holds the lookup, it or the next sync applies them.
    let pending:ReturnType<typeof syncSearch>;
    try{pending=syncSearch(name,false,syncBudget);}
    catch(e){if(!String((e as Error).message).includes('another process holds'))throw e;pending={source:'',applied:0,target:recorded};}
    if(!pending){synced=true;remainingBehind=0;}
    else {synced=false;remainingBehind=Math.max(0,pending.target-pending.applied);}
  }
  return {index:name,windowSeconds:effectiveWindow,listed,skippedUnchanged,recorded,truncated,synced,remainingBehind,
    ...(budgeted?{remainingRoots:unfinished.map(u=>u.root)}:{}),elapsedMs:Math.round(performance.now()-started)};
}

/** Smartly extend or refresh specific folder(s) inside an existing prepared index
 *  without re-scanning the rest of the scope: upserts current files + size/mtime
 *  and prunes deleted entries under those folders. */
export async function extendIndex(name:string,folders:string[],maxPaths=250_000,signal?:AbortSignal){
  const scope=indexStatus().find(s=>s.name===name);
  if(!scope?.exists)throw new Error(`No saved index ${name}; create it first`);
  if(!folders.length)throw new Error('Specify at least one folder to extend/refresh');
  const below=(p:string,r:string)=>p===r||p.startsWith(r.endsWith('/')?r:r+'/');
  const excluded=listExclusions(name);
  const resolved=[...new Set(folders.map(raw=>{
    const expanded=raw==='~'?os.homedir():raw.startsWith('~/')?path.join(os.homedir(),raw.slice(2)):raw;
    const p=fs.realpathSync(path.resolve(expanded)).replace(/\/+$/,'')||'/';
    if(!fs.statSync(p).isDirectory())throw new Error(`Not a folder: ${raw}`);
    if(p==='/')throw new Error('Use fe catch-up or fe index for root "/" instead of fe extend');
    if(!scope.paths.some(s=>below(p,s)))throw new Error(`${p} is outside the ${name} index roots`);
    if(excluded.some(ex=>below(p,ex)))throw new Error(`${p} is de-indexed in ${name}; run "fe deindex restore" first`);
    return p;
  }))].sort();

  const started=performance.now();
  const args=['--absolute-path','--color=never','--print0','--threads','2'];
  if(scope.options.includeHidden)args.push('--hidden');
  if(scope.options.includeIgnored)args.push('--no-ignore');
  for(const e of scope.exclusions)args.push('--exclude',e);
  args.push('',...resolved);

  const discovered:string[]=[];
  const child=track(spawn(FD,args,{stdio:['ignore','pipe','ignore']}));
  const kill=()=>child.kill('SIGKILL');signal?.addEventListener('abort',kill,{once:true});
  try{
    let rest='';
    for await(const chunk of child.stdout!){
      rest+=chunk.toString('utf8');
      const parts=rest.split('\0');rest=parts.pop()!;
      for(const raw of parts){
        if(!raw)continue;
        discovered.push(raw.replace(/\/+$/,'')||'/');
        if(discovered.length>maxPaths){kill();throw new Error(`Folder exceeds ${maxPaths} paths; extend narrower subfolders`);}
      }
      if(signal?.aborted)throw new Error('Extend canceled');
    }
  }finally{signal?.removeEventListener('abort',kill);kill();}

  const presentSet=new Set<string>([...resolved,...discovered]);
  let added=0,updated=0,removed=0;
  const searchFile=searchIndexPath(name);
  if(fs.existsSync(searchFile)){
    const release=acquireLock(searchFile+'.lock');
    const db=new Database(searchFile);
    try{
      db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;');
      const getMeta=(key:string)=>db.query('SELECT value FROM meta WHERE key=?').get(key)?.value;
      const setMeta=(key:string,value:string|number)=>db.query('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,String(value));
      const directChanges=():number=>db.query('SELECT changes() AS n').get().n;
      let rowCount=getMeta('rowCountVersion')==='1'?Number(getMeta('indexedRows')):db.query('SELECT count(*) AS n FROM files').get().n;

      const addParent=db.query('INSERT OR IGNORE INTO directories(path,pathKey) VALUES (?,?)');
      const findParent=db.query('SELECT id FROM directories WHERE path=?');
      const addFile=db.query('INSERT OR IGNORE INTO files(parent,name,nameKey,slash,size,mtime,dir) VALUES (?,?,?,?,?,?,?)');
      const updFile=db.query('UPDATE files SET size=?,mtime=?,dir=?,slash=? WHERE parent=? AND name=?');
      const delFile=db.query('DELETE FROM files WHERE id=?'),saveCreated=creationUpdater(db);
      const parents=new Map<string,number>();
      const parentId=(dir:string)=>{
        let id=parents.get(dir);
        if(id===undefined){
          addParent.run(dir,dir.normalize('NFC').toLowerCase());
          id=findParent.get(dir).id;
          if(parents.size>=8192)parents.delete(parents.keys().next().value!);
          parents.set(dir,id!);
        }
        return id!;
      };

      // Find any previously indexed rows under these folders that no longer exist on disk.
      const staleIds:number[]=[];
      for(const folder of resolved){
        const prefix=folder+'/',upper=prefix.slice(0,-1)+'0';
        const existing=db.query("SELECT f.id,d.path || f.name AS full FROM files f JOIN directories d ON d.id=f.parent WHERE d.path>=? AND d.path<?").all(prefix,upper) as {id:number;full:string}[];
        for(const row of existing){
          if(!presentSet.has(row.full.replace(/\/+$/,'')||'/'))staleIds.push(row.id);
        }
      }

      db.transaction(()=>{
        for(const id of staleIds){delFile.run(id);removed+=directChanges();}
        for(const p of presentSet){
          let size:number|null=null,mtime:number|null=null,dirFlag=0,slash=0;
          try{
            const st=fs.lstatSync(p);
            dirFlag=Number(st.isDirectory());
            slash=dirFlag;
            size=st.size;mtime=st.mtimeMs;
          }catch{saveCreated?.run(0,path.dirname(p).replace(/\/$/,'')+'/',path.basename(p));continue;}
          const parent=path.dirname(p).replace(/\/$/,'')+'/';
          const base=path.basename(p);
          const pid=parentId(parent);
          addFile.run(pid,base,base.normalize('NFC').toLowerCase(),slash,size,mtime,dirFlag);
          if(directChanges()>0){added++;}
          else {updFile.run(size,mtime,dirFlag,slash,pid,base);updated++;}
          saveCreated?.run(readCreatedMs(p),parent,base);
        }
        rowCount=Math.max(0,rowCount+added-removed);
        setMeta('indexedRows',rowCount);
        setMeta('rowCountVersion',1);
        setMeta('namesRevision',Number(getMeta('namesRevision')??0)+1);
        setMeta('propertiesRevision',Number(getMeta('propertiesRevision')??0)+1);
      })();
    }finally{try{db.close();}finally{release();}}
  }

  // Record in live.sqlite so live journal stays consistent if tracked.
  const stamp=baseStamp(name);
  const live=openLive();
  try{
    live.exec('PRAGMA busy_timeout=5000;');
    live.exec('BEGIN IMMEDIATE');
    let previous:number|undefined;
    try {
      previous=live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(name,stamp)?.revision;
      if(previous!==undefined){
        const revision=previous+1;
        const upsert=live.query('INSERT INTO changes VALUES (?,?,1,?,?) ON CONFLICT(scope,path) DO UPDATE SET present=1,tree=excluded.tree,revision=excluded.revision');
        for(const folder of resolved)upsert.run(name,folder,1,revision);
        for(const p of discovered)upsert.run(name,p,0,revision);
        live.query('UPDATE scopes SET revision=?,lastChange=? WHERE name=?').run(revision,new Date().toISOString(),name);
      }
      live.exec('COMMIT');
    }catch(error){if(live.inTransaction)live.exec('ROLLBACK');throw error;}
    if(previous!==undefined&&fs.existsSync(searchFile)){
      const rel=acquireLock(searchFile+'.lock');
      const db=new Database(searchFile);
      try{
        db.query(`UPDATE meta SET value=? WHERE key='liveRevision' AND value=?
          AND (SELECT value FROM meta WHERE key='source')=?
          AND coalesce((SELECT value FROM meta WHERE key='syncPartialRevision'),'0')='0'`).run(String(previous+1),String(previous),stamp);
      }finally{try{db.close();}finally{rel();}}
    }
  }finally{live.close();}

  return {index:name,folders:resolved,scanned:discovered.length,added,updated,removed,elapsedMs:Math.round(performance.now()-started)};
}
