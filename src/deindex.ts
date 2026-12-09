import * as fs from 'node:fs';
import * as path from 'node:path';
import {Database} from 'bun:sqlite';
import {acquireLock,addExclusions,BUILTIN_SCOPES,editExclusionsStore,listExclusions,normalizeExcludePath,profile,removeExclusion,removeProfile,validateName} from './catalog';
import {INDEX_DIR} from './engine';
import {baseStamp,hasMergedChanges,livePath} from './delta';
import {searchIndexPath} from './path-search';

export {listExclusions,addExclusions,removeExclusion};

/** Immediately remove files/subtrees from the fast lookup and live journal without rebuilding the index. */
export function deindexPaths(index:string,rawPaths:string[],persistExclude=true){
  validateName(index);
  if(!rawPaths.length)throw new Error('Specify at least one path to de-index');
  const targets=[...new Set(rawPaths.map(normalizeExcludePath))];
  let removedFiles=0,removedDirectories=0,journalUpdated=false;

  const searchFile=searchIndexPath(index);
  let previousLiveRevision:number|null=null;
  let searchLock:(()=>void)|undefined;
  let db:Database|undefined;
  try{
    if(fs.existsSync(searchFile)){
      searchLock=acquireLock(searchFile+'.lock');
      db=new Database(searchFile);
      db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;');
      const getMeta=(key:string)=>db!.query('SELECT value FROM meta WHERE key=?').get(key)?.value;
      const setMeta=(key:string,value:string|number)=>db!.query('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,String(value));
      const directChanges=():number=>db!.query('SELECT changes() AS n').get().n;
      const prevRevRaw=getMeta('liveRevision');
      previousLiveRevision=prevRevRaw!==undefined&&/^\d+$/.test(prevRevRaw)?Number(prevRevRaw):null;
      let rowCount=getMeta('rowCountVersion')==='1'?Number(getMeta('indexedRows')):db.query('SELECT count(*) AS n FROM files').get().n;

      const delExact=db.query('DELETE FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
      const delSubtreeFiles=db.query('DELETE FROM files WHERE parent IN (SELECT id FROM directories WHERE path>=? AND path<?)');
      const delDirFts=db.query("INSERT INTO directories_fts(directories_fts,rowid,pathKey) SELECT 'delete',id,pathKey FROM directories WHERE path>=? AND path<?");
      const delDirs=db.query('DELETE FROM directories WHERE path>=? AND path<?');

      db.transaction(()=>{
        for(const target of targets){
          const parent=path.dirname(target).replace(/\/$/,'')+'/';
          const name=path.basename(target);
          delExact.run(parent,name);
          removedFiles+=directChanges();
          const prefix=target+'/';
          const upper=prefix.slice(0,-1)+'0';
          delSubtreeFiles.run(prefix,upper);
          removedFiles+=directChanges();
          delDirFts.run(prefix,upper);
          delDirs.run(prefix,upper);
          removedDirectories+=directChanges();
        }
        rowCount=Math.max(0,rowCount-removedFiles);
        if(removedFiles>0||removedDirectories>0){
          setMeta('indexedRows',rowCount);
          setMeta('rowCountVersion',1);
          setMeta('namesRevision',Number(getMeta('namesRevision')??0)+1);
          setMeta('propertiesRevision',Number(getMeta('propertiesRevision')??0)+1);
        }
      })();
    }

    // Record tombstones/barriers in live.sqlite if this scope is tracked there.
    if(fs.existsSync(livePath())){
      let stamp:string|undefined;
      try{stamp=baseStamp(index);}catch{}
      const live=new Database(livePath());
      try{
        live.exec('PRAGMA busy_timeout=5000;');
        const state=stamp?live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(index,stamp):null;
        if(state){
          const nextRev=state.revision+1;
          const merged=hasMergedChanges(live);
          live.transaction(()=>{
            const upsertChange=live.query('INSERT INTO changes VALUES (?,?,0,1,?) ON CONFLICT(scope,path) DO UPDATE SET present=0,tree=1,revision=excluded.revision');
            const upsertBarrier=merged?live.query('INSERT INTO tree_barriers VALUES (?,?,?) ON CONFLICT(scope,path) DO UPDATE SET revision=max(revision,excluded.revision)'):undefined;
            const delChangePrefix=live.query('DELETE FROM changes WHERE scope=? AND path>=? AND path<?');
            const delMergedPrefix=merged?live.query('DELETE FROM merged_changes WHERE scope=? AND path>=? AND path<?'):undefined;
            for(const target of targets){
              const prefix=target+'/';
              const upper=prefix.slice(0,-1)+'0';
              delChangePrefix.run(index,prefix,upper);
              delMergedPrefix?.run(index,prefix,upper);
              upsertChange.run(index,target,nextRev);
              upsertBarrier?.run(index,target,nextRev);
            }
            live.query('UPDATE scopes SET revision=?,lastChange=? WHERE name=?').run(nextRev,new Date().toISOString(),index);
          })();
          journalUpdated=true;
          if(db&&previousLiveRevision!==null&&previousLiveRevision===state.revision){
            db.query('INSERT OR REPLACE INTO meta VALUES (?,?)').run('liveRevision',String(nextRev));
          }
        }
      }finally{live.close();}
    }
  }finally{
    try{db?.close();}finally{searchLock?.();}
  }

  const exclusions=persistExclude?addExclusions(index,targets):listExclusions(index);
  return {index,paths:targets,removedFiles,removedDirectories,journalUpdated,excluded:persistExclude,exclusions};
}

function sizeOfEntry(p:string):number {
  try{
    const st=fs.lstatSync(p);
    if(!st.isDirectory())return st.size;
    let total=0;
    for(const entry of fs.readdirSync(p))total+=sizeOfEntry(path.join(p,entry));
    return total;
  }catch{return 0;}
}

/** Completely de-index a scope, removing only its Find Everything cache files and (for custom scopes) its catalog profile. User files are never touched. */
export function deindexScope(index:string){
  validateName(index);
  const candidates=[
    `index-${index}.txt`,
    `index-${index}.json`,
    `index-${index}.txt.settings`,
    `index-${index}.txt.lock`,
    `index-${index}.d`,
    `index-${index}.txt.compacting`,
    `search-${index}.sqlite`,
    `search-${index}.sqlite-wal`,
    `search-${index}.sqlite-shm`,
    `search-${index}.sqlite-journal`,
    `search-${index}.sqlite.lock`,
    `search-${index}.sqlite.building`,
    `search-${index}.sqlite.building-wal`,
    `search-${index}.sqlite.building-shm`,
    `search-${index}.sqlite.combine`,
    `search-${index}.sqlite.combine-wal`,
    `search-${index}.sqlite.combine-shm`,
    `counts-${index}.sqlite`,
    `counts-${index}.sqlite-wal`,
    `counts-${index}.sqlite-shm`,
    `counts-${index}.sqlite-journal`,
    `media-${index}.sqlite`,
    `media-${index}.sqlite-wal`,
    `media-${index}.sqlite-shm`,
    `media-${index}.sqlite-journal`,
    `sound-${index}.sqlite`,
    `sound-${index}.sqlite-wal`,
    `sound-${index}.sqlite-shm`,
    `sound-${index}.sqlite-journal`,
    `content-${index}.sqlite`,
    `content-${index}.sqlite-wal`,
    `content-${index}.sqlite-shm`,
    `content-${index}.sqlite-journal`,
    `meaning-${index}.sqlite`,
    `meaning-${index}.sqlite-wal`,
    `meaning-${index}.sqlite-shm`,
    `meaning-${index}.sqlite-journal`,
  ];
  const removedFiles:string[]=[];
  let freedBytes=0;
  for(const name of candidates){
    const full=path.join(INDEX_DIR,name);
    if(!fs.existsSync(full))continue;
    freedBytes+=sizeOfEntry(full);
    fs.rmSync(full,{recursive:true,force:true});
    removedFiles.push(name);
  }
  if(fs.existsSync(livePath())){
    const live=new Database(livePath());
    try{
      live.exec('PRAGMA busy_timeout=5000;');
      const tables=['scopes','changes','tree_barriers','merge_queue','jobs','directory_retries','directory_retry_seeds','directory_retry_providers'];
      live.transaction(()=>{
        for(const table of tables){
          const exists=live.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
          if(!exists)continue;
          const col=table==='scopes'?'name':'scope';
          live.query(`DELETE FROM ${table} WHERE ${col}=?`).run(index);
        }
      })();
    }finally{live.close();}
  }
  editExclusionsStore(s=>{delete s.scopes[index];});
  let profileRemoved=false;
  if(!BUILTIN_SCOPES.includes(index)&&profile(index)){
    removeProfile(index);
    profileRemoved=true;
  }
  return {index,removedFiles:removedFiles.length,freedBytes,profileRemoved};
}
