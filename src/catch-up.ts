import {spawn} from 'node:child_process';
import path from 'node:path';
import {FD,indexStatus,track} from './engine';
import {baseStamp,openLive} from './delta';

/** Dropped or missed filesystem events leave files that the live journal never saw. This lists what
 * changed within a window using the scope's own scan rules and records those paths as present in the
 * journal, so the ordinary bounded sync and the recent-journal overlay make them searchable without a
 * full rescan. It never deletes anything: removals stay with the watcher and explicit reconciliation. */
export async function catchUpRecent(name:string,windowSeconds:number,roots:string[]=[],maxPaths=400_000,signal?:AbortSignal){
  if(!Number.isFinite(windowSeconds)||windowSeconds<60||windowSeconds>90*86400)throw new Error('Window must be 1 minute to 90 days');
  const scope=indexStatus().find(s=>s.name===name);
  if(!scope?.exists)throw new Error(`No saved index ${name}; create it first`);
  const args=['--absolute-path','--color=never','--print0','--threads','2','--changed-within',`${Math.ceil(windowSeconds)}s`];
  if(scope.options.includeHidden)args.push('--hidden');
  if(scope.options.includeIgnored)args.push('--no-ignore');
  for(const e of scope.exclusions)args.push('--exclude',e);
  const below=(p:string,r:string)=>p===r||p.startsWith(r.endsWith('/')?r:r+'/');
  const chosen=roots.length?roots.map(r=>path.resolve(r)):scope.paths;
  for(const r of chosen)if(!scope.paths.some(s=>below(r,s)))throw new Error(`${r} is outside the ${name} index roots`);
  args.push('',...chosen);
  const db=openLive();
  const state=db.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(name,baseStamp(name));
  if(!state){db.close();throw new Error(`No live journal for the current ${name} snapshot; run fe watch or fe reconcile first`);}
  db.exec('PRAGMA busy_timeout=10000');
  const upsert=db.query('INSERT INTO changes VALUES (?,?,1,0,?) ON CONFLICT(scope,path) DO UPDATE SET present=1,revision=excluded.revision');
    const started=performance.now();let listed=0,recorded=0,batch:string[]=[];
  const flush=()=>{
    if(!batch.length)return;
    const paths=batch;batch=[];
    // One immediate transaction per batch: the watcher also advances scopes.revision.
    db.exec('BEGIN IMMEDIATE');
    try{
      const row=db.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(name,baseStamp(name));
      if(!row)throw new Error('The snapshot changed during catch-up');
      const revision=row.revision+1;let added=0;
      for(const p of paths){upsert.run(name,p,revision);added++;}
      db.query('UPDATE scopes SET revision=?,lastChange=? WHERE name=?').run(revision,new Date().toISOString(),name);
      db.exec('COMMIT');recorded+=added;
    }catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}
  };
  const child=track(spawn(FD,args,{stdio:['ignore','pipe','ignore']}));
  const kill=()=>child.kill('SIGKILL');signal?.addEventListener('abort',kill,{once:true});
  try{
    let rest='';
    for await(const chunk of child.stdout!){
      rest+=chunk.toString('utf8');
      const parts=rest.split('\0');rest=parts.pop()!;
      for(const raw of parts){
        if(!raw)continue;
        listed++;if(listed>maxPaths){kill();throw new Error(`More than ${maxPaths} changed paths; narrow the window or choose folders with --path`);}
        batch.push(raw);
        if(batch.length>=2000)flush();
      }
      if(signal?.aborted)throw new Error('Catch-up canceled');
    }
    flush();
  }finally{signal?.removeEventListener('abort',kill);kill();db.close();}
  return {index:name,windowSeconds,listed,recorded,elapsedMs:Math.round(performance.now()-started)};
}
