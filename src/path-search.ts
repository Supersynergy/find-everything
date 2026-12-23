import { Database } from 'bun:sqlite';
import {readCreatedMs} from './creation-time';
import {createHash} from 'node:crypto';
import type {RecentCandidates} from './recent-files';
import * as fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { acquireLock, validateName } from './catalog';
import { INDEX_DIR, INDEX_FREE_RESERVE_BYTES, indexPathFor, ParsedQuery, dmCutoff, matchesSize, compareSearchProperties } from './engine';
import { baseStamp, deltaFor, livePath, hasMergedChanges, journalChanges, liveRevisionFor, openLiveReadonly } from './delta';
import {omissionRules,omitted,NOISE_NAMES,NOISE_SUFFIXES} from './file-filters';
import {contentBucketSql,preferApplications,relevanceOrder,relevanceScore} from './search-ranking';
import {preparedFileStamp} from './search-cache';
import {countCacheKey,readExactCounts,writeExactCounts,type ExactCounts} from './count-cache';
import {nameText,namesOnly,queryMatcher,smartCase,unionTextConstraint,wordMatch} from './query-match';
import {priorityRoots} from './scan-plan';

export const searchIndexPath = (index:string) => path.join(INDEX_DIR,`search-${validateName(index)}.sqlite`);
const VERSION='3';
export const SEARCH_DISK_LIMIT_BYTES=48*1024**3;
export function searchByteBudget(freeBytes:number,currentBytes=0):number {
  if(!Number.isFinite(freeBytes)||freeBytes<=INDEX_FREE_RESERVE_BYTES||!Number.isSafeInteger(currentBytes)||currentBytes<0)throw new Error('Not enough free disk space to prepare search; keep at least 2 GiB free');
  return Math.min(SEARCH_DISK_LIMIT_BYTES,Math.floor(currentBytes+freeBytes-INDEX_FREE_RESERVE_BYTES));
}
const FULL="d.path || f.name || CASE WHEN f.slash=1 THEN '/' ELSE '' END";
const EXT_EXPR="CASE WHEN instr(nameKey,'.')=0 THEN '' ELSE substr(nameKey,length(rtrim(nameKey,replace(nameKey,'.','')))+1) END";
const FILE_EXT_EXPR="CASE WHEN instr(f.nameKey,'.')=0 THEN '' ELSE substr(f.nameKey,length(rtrim(f.nameKey,replace(f.nameKey,'.','')))+1) END";
type RowSet={table:string;count:number};
const connections=new Map<string,{db:Database;stamp:string;inode:number;revision:string;observedRevision:string;propertiesRevision:string;fileStamp:string;directoryCounts:Map<string,number>;counts:Map<string,ExactCounts>;sets:Map<string,RowSet|null>;seeds:Map<string,boolean>;apps:{id:number;nameKey:string}[]|undefined;sequence:number;directories:number;rows:number}>();
let propertyConnection:{index:string;stamp:string;db:Database}|undefined;
const getMeta=(db:Database,key:string)=>db.query('SELECT value FROM meta WHERE key=?').get(key)?.value;
const directChanges=(db:Database):number=>db.query('SELECT changes() AS n').get().n;
const setMeta=(db:Database,key:string,value:string|number)=>db.query('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,String(value));
const readerWait=(preview:boolean)=>preview?40:1000;
function tune(db:Database,preview=false) {db.exec(`PRAGMA busy_timeout=${readerWait(preview)}; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY; PRAGMA threads=1;`);}
// Readers keep the whole accelerator reachable through one mapping instead of
// copying every trigram page through read(2); the page cache grows to 64 MiB so
// repeated keystrokes stop re-reading the same B-tree and FTS pages.
function tuneReader(db:Database,preview=false) {db.function('fe_word',{deterministic:true},(s:string,t:string,c:number)=>Number(wordMatch(s,t,!!c)));db.function('fe_nfc',{deterministic:true},(s:string)=>s.normalize('NFC'));db.exec(`PRAGMA busy_timeout=${readerWait(preview)}; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY; PRAGMA threads=2;`);}
function closeCached(index:string) {const c=connections.get(index);if(c){c.db.close();connections.delete(index);}}
function closeProperties(index:string){if(propertyConnection?.index===index){propertyConnection.db.close();propertyConnection=undefined;}}
function openProperties(index:string,preview=false):Database|undefined {
  const file=searchIndexPath(index);if(!fs.existsSync(file))return;
  const stat=fs.statSync(file),source=baseStamp(index),stamp=`${stat.mtimeMs}:${stat.size}:${source}`;
  if(propertyConnection?.index===index&&propertyConnection.stamp===stamp){propertyConnection.db.exec(`PRAGMA busy_timeout=${preview?40:1000}`);return propertyConnection.db;}
  if(propertyConnection)closeProperties(propertyConnection.index);
  const db=new Database(file,{readonly:true});
  try {
    tune(db,preview);db.exec('PRAGMA cache_size=-1024');
    if(!['2',VERSION].includes(getMeta(db,'version'))||getMeta(db,'source')!==source||getMeta(db,'ready')!=='1'){db.close();return;}
    propertyConnection={index,stamp,db};return db;
  }catch(e){db.close();throw e;}
}
const damagedCache=(e:any)=>['SQLITE_CORRUPT','SQLITE_NOTADB'].includes(e.code)||/not a database|database disk image is malformed|no such table: (meta|files|directories)/i.test(String(e.message));
function splitPath(p:string) {const clean=p.replace(/\/$/,'')||'/';return {parent:path.dirname(clean).replace(/\/$/,'')+'/',name:path.basename(clean),slash:p.endsWith('/')&&p!=='/'?1:0};}
function openReady(index:string,normalized=false,preview=false):Database|undefined {
  const file=searchIndexPath(index);if(!fs.existsSync(file))return;
  // Keep TEMP sets and SQLite pages across in-place metadata updates. An atomic
  // replacement has a new inode; logical revisions are checked inside each read.
  const s=fs.statSync(file),stamp=`${s.dev}:${s.ino}:${s.birthtimeMs}:${baseStamp(index)}`;
  const previous=connections.get(index);if(previous?.stamp===stamp&&(!normalized||getMeta(previous.db,'version')===VERSION)){closeCached(previousKey(index));connections.delete(index);connections.set(index,previous);previous.db.exec(`PRAGMA busy_timeout=${preview?40:1000}`);return previous.db;}
  closeCached(index);
  const db=new Database(file,{readonly:true});
  try {
    tuneReader(db,preview);
    if(!(normalized?[VERSION]:['2',VERSION]).includes(getMeta(db,'version'))||getMeta(db,'source')!==baseStamp(index)||getMeta(db,'ready')!=='1'){db.close();return;}
    closeCached(previousKey(index));
    remember(index,db,stamp,s.ino);return db;
  } catch(e){db.close();throw e;}
}
function remember(key:string,db:Database,stamp:string,inode:number){
  while(connections.size>=3)closeCached(connections.keys().next().value!);
  const stored=getMeta(db,'indexedRows'),valid=getMeta(db,'rowCountVersion')==='1'&&/^\d+$/.test(stored??'')&&Number.isSafeInteger(Number(stored));
  const context={db,stamp,inode,revision:'',observedRevision:'',propertiesRevision:'',fileStamp:'',directoryCounts:new Map<string,number>(),counts:new Map<string,ExactCounts>(),sets:new Map<string,RowSet|null>(),seeds:new Map<string,boolean>(),apps:undefined as {id:number;nameKey:string}[]|undefined,sequence:0,directories:-1,rows:valid?Number(stored):db.query('SELECT count(*) AS n FROM files').get().n};
  connections.set(key,context);
}
/** Read-only progress of a lookup being prepared: rows searchable so far, bytes
 * of the path snapshot read, and whether its preparing process is still alive. */
export function buildingStatus(index:string) {
  const file=searchIndexPath(index),stage=file+'.building';if(!fs.existsSync(stage))return;
  let db:Database|undefined;
  try {
    db=openStage(stage);
    const source=getMeta(db,'source'),rows=Number(getMeta(db,'rows')??0),bytesRead=Number(getMeta(db,'offset')??0);
    let totalBytes=0;try{totalBytes=fs.statSync(indexPathFor(index)).size;}catch{}
    let active=false;
    try{const owner=Number(fs.readFileSync(file+'.lock','utf8'));if(Number.isInteger(owner)&&owner>0){process.kill(owner,0);active=true;}}catch(e){if(e.code==='EPERM')active=true;}
    return {index,rows,bytesRead,totalBytes,current:source===baseStamp(index),active,updatedAt:new Date(fs.statSync(stage).mtimeMs).toISOString()};
  } catch(e) {
    if(!/ENOENT|BUSY|CANTOPEN|locked|no such table: meta|unable to open/i.test(String(e.code)+':'+String(e.message)))throw e;
  } finally {db?.close();}
}
// Never keep the stage open: its builder must switch it out of WAL mode to finish.
function openStage(stage:string,preview=false):Database {
  let db:Database|undefined;
  try {db=new Database(stage,{readonly:true});tuneReader(db,preview);db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();return db;}
  catch(e:any){
    try{db?.close();}catch{}
    if(!/CANTOPEN|unable to open database file/i.test(`${e?.code??''} ${e?.message??''}`))throw e;
    const fallback=new Database(stage,{create:false});
    try{tuneReader(fallback,preview);fallback.exec('PRAGMA query_only=ON');fallback.query('SELECT 1 FROM sqlite_master LIMIT 1').get();return fallback;}
    catch(error){fallback.close();throw error;}
  }
}
export function canSearchBuilding(pq:ParsedQuery){
  return !pq.sizeFilter&&!pq.dmFilter&&!pq.dcFilter&&!['big','small','new','old'].includes(pq.sort||'')&&!pq.contentCandidates?.length&&!pq.constraints.some(c=>c.special)&&(pq.fuzzy.length>0||pq.constraints.length>0);
}
const BUILDING_BUDGET_MS=300,BUILDING_CANDIDATES=5000;
/** Partial answer from the lookup still being prepared. Its rows follow the snapshot
 * file, which lists priority folders first. Candidates come from the trigram index
 * of the longest search word (or a bounded row-order scan) and are all verified by
 * the regular matcher, so there are no false hits, only missing ones. */
export function searchBuilding(index:string,pq:ParsedQuery,limit:number,offset:number,preview=false) {
  const stage=searchIndexPath(index)+'.building';if(!fs.existsSync(stage)||!canSearchBuilding(pq))return;
  const source=baseStamp(index),db=openStage(stage,preview);
  try {
    db.exec('BEGIN');
    if(getMeta(db,'source')!==source||getMeta(db,'version')!==VERSION)return;
    const rows=Number(getMeta(db,'rows')??0),bytesRead=Number(getMeta(db,'offset')??0);if(!rows)return;
    const {paths,matched}=lookupCandidates(db,pq,limit,offset,false);
    return {paths,offset,nextOffset:offset+paths.length<matched?offset+paths.length:null,
      snapshotId:`${source}:0:0:pending:building:${rows}`,snapshot:true,complete:false,
      coverage:{indexed:rows,matched,metadataUnknown:null},engine:'sqlite-building',partial:{rows,bytesRead,totalBytes:fs.statSync(indexPathFor(index)).size},
      warnings:[`Partial results: ${rows.toLocaleString('en-US')} paths are searchable so far; the lookup is still being prepared.`,'Configured exclusions and file permissions apply.']};
  } finally {if(db.inTransaction)db.exec('ROLLBACK');db.close();}
}
type LookupCandidate={id:number;path:string;size:number|null;mtime:number|null;dir:number|null};
function lookupCandidates(db:Database,pq:ParsedQuery,limit:number,offset:number,previous:boolean){
  const started=performance.now(),matches=matcher(pq),seen=new Set<number>();
  const properties=new Map<string,LookupCandidate>();
  const date=pq.dmFilter?dmCutoff(pq.dmFilter,Math.floor(Date.now()/60000)*60000):undefined;
  const propertyOrder=['new','old','big','small','type','type-desc'].includes(pq.sort||'');
  const ranked=!pq.sort||pq.sort==='relevance',roots=priorityRoots();
  const priority=(p:string)=>{
    const i=roots.findIndex(root=>p===root||p.startsWith(root+'/'));
    return i===roots.length-2&&p.startsWith(roots.at(-1)!+'/')?roots.length-1:i<0?roots.length:i;
  };
  const heap=new PageHeap(offset+limit,pq.sort||'name',ranked?pq:undefined,ranked&&!previous?priority:undefined);
  let matched=0,checked=0;
  const take=(r:LookupCandidate)=>{
    if(seen.has(r.id))return;seen.add(r.id);checked++;
    if(!matches(r.path)||(pq.sizeFilter&&!matchesSize(r.size,pq.sizeFilter))||date!==undefined&&(r.mtime===null||(pq.dmFilter?.older?r.mtime>date:r.mtime<date)))return;
    matched++;properties.set(r.path,r);if(!propertyOrder)heap.add(r.path);
  };
  const fields=`f.id,${FULL} AS path,f.size,f.mtime,f.dir`;
  const texts=[...termGroups(pq).filter(g=>g.length===1).map(g=>g[0]),...pq.constraints.filter(c=>!c.negate&&c.literal!==undefined&&c.field!=='folder').map(c=>c.literal!)];
  const term=texts.flatMap(t=>t.normalize('NFC').toLowerCase().split('/')).filter(t=>[...t].length>=3).sort((a,b)=>b.length-a.length)[0];
  if(term){
    const quoted='"'+term.replace(/"/g,'""')+'"';
    for(const r of db.query(`SELECT ${fields} FROM (SELECT rowid FROM names_fts WHERE names_fts MATCH ? LIMIT ?) m JOIN files f ON f.id=m.rowid JOIN directories d ON d.id=f.parent`).iterate(quoted,BUILDING_CANDIDATES) as Iterable<LookupCandidate>){
      take(r);if(checked%256===0&&performance.now()-started>BUILDING_BUDGET_MS)break;
    }
    if(!(namesOnly(pq)&&texts.every(t=>nameText(pq,t)))&&checked<BUILDING_CANDIDATES&&performance.now()-started<BUILDING_BUDGET_MS)
      for(const r of db.query(`SELECT ${fields} FROM (SELECT rowid FROM directories_fts WHERE directories_fts MATCH ? LIMIT 256) m CROSS JOIN files f ON f.parent=m.rowid JOIN directories d ON d.id=f.parent LIMIT ?`).iterate(quoted,BUILDING_CANDIDATES-checked) as Iterable<LookupCandidate>){
        take(r);if(checked%256===0&&performance.now()-started>BUILDING_BUDGET_MS)break;
      }
  } else {
    // Short words or extensions only: scan rows in their (priority) order within the budget.
    const suffixes=pq.constraints.flatMap(c=>!c.negate&&c.suffixes?c.suffixes.map(s=>'*'+s.toLowerCase()):[]);
    const short=texts.map(t=>t.normalize('NFC').toLowerCase())[0];
    const condition=short?'instr(d.pathKey||f.nameKey,?)>0':suffixes.length?'('+suffixes.map(()=>'f.nameKey GLOB ?').join(' OR ')+')':'1';
    const conditionArgs=short?[short]:suffixes.length?suffixes:[];
    const window=db.query(`SELECT ${fields} FROM files f JOIN directories d ON d.id=f.parent WHERE f.id>? AND f.id<=? AND ${condition} ORDER BY f.id`);
    const last=Number(db.query('SELECT max(id) AS n FROM files').get().n??0);
    scan: for(let low=0;low<last&&performance.now()-started<BUILDING_BUDGET_MS;low+=4096)
      for(const r of window.iterate(low,low+4096,...conditionArgs) as Iterable<LookupCandidate>){
        take(r);if(checked>=BUILDING_CANDIDATES||performance.now()-started>=BUILDING_BUDGET_MS)break scan;
      }
  }
  const paths=propertyOrder?[...properties.values()].sort((a,b)=>compareSearchProperties(a,b,pq.sort!)).slice(offset,offset+limit).map(r=>r.path):heap.page(offset);
  return {paths,matched,properties:paths.map(p=>properties.get(p)!)};
}
// A finished lookup of an older path snapshot of the same scope. Kept under its
// own key so readiness checks of the current snapshot never see it as current.
const previousKey=(index:string)=>index+'#previous';
// Below this snapshot size the complete streaming answer is fast enough; above it, fall back to lookups.
export const LOOKUP_FALLBACK_MIN_BYTES=Number(process.env.FE_LOOKUP_FALLBACK_MIN_BYTES)>=0&&process.env.FE_LOOKUP_FALLBACK_MIN_BYTES?Number(process.env.FE_LOOKUP_FALLBACK_MIN_BYTES):256*1024**2;
function openPrevious(index:string,preview=false):Database|undefined {
  const file=searchIndexPath(index);if(!fs.existsSync(file))return;
  const key=previousKey(index),s=fs.statSync(file),stamp=`${s.dev}:${s.ino}:${s.birthtimeMs}`;
  const cached=connections.get(key);if(cached?.stamp===stamp){connections.delete(key);connections.set(key,cached);cached.db.exec(`PRAGMA busy_timeout=${preview?40:1000}`);return cached.db;}
  closeCached(key);
  const db=new Database(file,{readonly:true});
  try {
    tuneReader(db,preview);
    if(getMeta(db,'version')!==VERSION||getMeta(db,'ready')!=='1'){db.close();return;}
    remember(key,db,stamp,s.ino);return db;
  } catch(e){db.close();throw e;}
}
function schema(db:Database,source:string) {
  tune(db);db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE directories(id INTEGER PRIMARY KEY,path TEXT UNIQUE,pathKey TEXT NOT NULL);
    CREATE TABLE files(id INTEGER PRIMARY KEY,parent INTEGER NOT NULL,name TEXT NOT NULL,nameKey TEXT NOT NULL,slash INTEGER DEFAULT 0,size INTEGER,mtime REAL,dir INTEGER,UNIQUE(parent,name));
    CREATE INDEX file_names ON files(nameKey,id);
    CREATE INDEX file_size ON files(size,id);
    CREATE INDEX file_modified ON files(mtime,id);
    CREATE VIRTUAL TABLE names_fts USING fts5(nameKey,content=files,content_rowid=id,tokenize=trigram,columnsize=0);
    CREATE VIRTUAL TABLE directories_fts USING fts5(pathKey,content=directories,content_rowid=id,tokenize=trigram,columnsize=0);
    CREATE TRIGGER directory_added AFTER INSERT ON directories BEGIN INSERT INTO directories_fts(rowid,pathKey) VALUES(new.id,new.pathKey); END;
    CREATE TRIGGER file_added AFTER INSERT ON files BEGIN INSERT INTO names_fts(rowid,nameKey) VALUES(new.id,new.nameKey); END;
    CREATE TRIGGER file_removed AFTER DELETE ON files BEGIN INSERT INTO names_fts(names_fts,rowid,nameKey) VALUES('delete',old.id,old.nameKey); END;`);
  db.transaction(()=>{for(const [key,value] of Object.entries({version:VERSION,source,offset:'0',rows:'0',ready:'0',liveRevision:'0',propertiesRevision:'0'}))setMeta(db,key,value);})();
}
function inserter(db:Database) {
  const parents=new Map<string,number>(), addParent=db.query('INSERT OR IGNORE INTO directories(path,pathKey) VALUES (?,?)'),findParent=db.query('SELECT id FROM directories WHERE path=?');
  const add=db.query('INSERT OR IGNORE INTO files(parent,name,nameKey,slash) VALUES (?,?,?,?)');
  return (p:string)=>{
    const s=splitPath(p);let id=parents.get(s.parent);
    if(id===undefined){addParent.run(s.parent,s.parent.normalize('NFC').toLowerCase());id=findParent.get(s.parent).id;if(parents.size>=8192)parents.delete(parents.keys().next().value!);parents.set(s.parent,id!);}
    add.run(id,s.name,s.name.normalize('NFC').toLowerCase(),s.slash);return directChanges(db);
  };
}

function orderedIndexes(db:Database) {
  db.exec(`CREATE INDEX IF NOT EXISTS directory_names ON directories(pathKey,id); CREATE INDEX IF NOT EXISTS parent_names ON files(parent,nameKey,id); CREATE INDEX IF NOT EXISTS file_ext ON files(${EXT_EXPR},id);`);
  setMeta(db,'ordered',1);
  setMeta(db,'extIndexed',1);
  if(getMeta(db,'rowCountVersion')!=='1'){setMeta(db,'indexedRows',db.query('SELECT count(*) AS n FROM files').get().n);setMeta(db,'rowCountVersion',1);}
}

function reuseMediaProperties(index:string,db:Database) {
  const file=path.join(INDEX_DIR,`media-${validateName(index)}.sqlite`);if(!fs.existsSync(file))return;
  const media=new Database(file,{readonly:true});
  try {
    if(getMeta(media,'indexStamp')!==baseStamp(index))return;
    const update=db.query('UPDATE files SET size=?,mtime=?,dir=? WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=? AND size IS NULL AND mtime IS NULL');
    let reused=0;
    db.transaction(()=>{
      for(const r of media.query('SELECT path,size,mtime,status FROM files WHERE size IS NOT NULL AND mtime IS NOT NULL LIMIT 100000').iterate()){
        const s=splitPath(r.path);reused+=update.run(r.size,r.mtime,r.status==='ok'?0:null,s.parent,s.name).changes;
      }
      if(reused)setMeta(db,'propertiesRevision',Number(getMeta(db,'propertiesRevision'))+1);
    })();
  }finally{media.close();}
}

/** boundedSync keeps the journal sync inside `seconds` (explicit prepare commands); other callers sync fully. */
export async function prepareSearch(index:string,seconds=60,maxRows=10000000,boundedSync=false) {
  const started=performance.now();
  const result=await prepareSnapshot(index,seconds,maxRows);
  if(!result.ready)return result;
  // A large live backlog takes minutes; stay within the caller's budget and leave the rest to the next sync.
  let pending:PendingSearch|undefined;
  try{pending=syncSearch(index,false,boundedSync?Math.max(1000,seconds*1000-(performance.now()-started)):0);}
  catch(e){if(!String((e as Error).message).includes('another process holds'))throw e;pending={source:'',applied:0,target:0};}
  return {...result,...searchIndexStatus(index),...(pending?{syncPending:true,remainingBehind:Math.max(0,pending.target-pending.applied)}:{})};
}

async function prepareSnapshot(index:string,seconds:number,maxRows:number) {
  const file=searchIndexPath(index),source=baseStamp(index);
  let ready:Database|undefined;
  try{ready=openReady(index,true);}catch(e){if(!damagedCache(e))throw e;}
  if(ready){
    if(getMeta(ready,'ordered')!=='1'||getMeta(ready,'extIndexed')!=='1'||getMeta(ready,'rowCountVersion')!=='1'){const release=acquireLock(file+'.lock');let db:Database|undefined;try{closeCached(index);db=new Database(file);tune(db);orderedIndexes(db);}finally{try{db?.close();}finally{release();}}}
    return {...searchIndexStatus(index),reused:true};
  }
  const release=acquireLock(file+'.lock'),stage=file+'.building';let db:Database|undefined;
  const started=performance.now(),deadline=started+seconds*1000;
  try {
    if(fs.existsSync(stage)) {
      try {db=new Database(stage);if(getMeta(db,'source')!==source||getMeta(db,'version')!==VERSION){db.close();db=undefined;}}
      catch(e){db?.close();db=undefined;if(!damagedCache(e))throw e;}
      if(!db)for(const suffix of ['', '-wal','-shm'])fs.rmSync(stage+suffix,{force:true});
    }
    if(!db){db=new Database(stage,{create:true});schema(db,source);}else tune(db);
    const disk=fs.statfsSync(INDEX_DIR),budget=searchByteBudget(disk.bavail*disk.bsize,fs.statSync(stage).size);
    let nextSpaceCheck=0;
    const checkDisk=()=>{
      const size=fs.statSync(stage).size+(fs.existsSync(stage+'-wal')?fs.statSync(stage+'-wal').size:0);
      if(size>budget)throw new Error('Search accelerator reached its disk budget; free space and resume preparation');
      const available=fs.statfsSync(INDEX_DIR);if(available.bavail*available.bsize<=INDEX_FREE_RESERVE_BYTES)throw new Error('Not enough free disk space to prepare search; keep at least 2 GiB free');
    };
    let offset=Number(getMeta(db,'offset')),rows=Number(getMeta(db,'rows')),processed=0;
    const stream=fs.createReadStream(indexPathFor(index),{start:offset,highWaterMark:256*1024}),lines=createInterface({input:stream,crlfDelay:Infinity});
    const add=inserter(db),batch:string[]=[];
    const commit=()=>{if(!batch.length)return;db!.transaction(()=>{for(const p of batch)add(p);setMeta(db!,'offset',offset);setMeta(db!,'rows',rows);})();batch.length=0;};
    let finished=true;
    try {
      for await(const p of lines) {
        if(p.length>1024*1024)throw new Error('Indexed path exceeds 1 MiB');
        offset+=Buffer.byteLength(p)+1;if(p){batch.push(p);rows++;processed++;}
        if(batch.length>=1024){commit();if(rows>=nextSpaceCheck){checkDisk();nextSpaceCheck=rows+65536;}await new Promise<void>(r=>setImmediate(r));}
        if(processed>=maxRows||performance.now()>=deadline){finished=false;break;}
      }
      commit();
    } finally {lines.close();stream.destroy();}
    if(baseStamp(index)!==source)throw new Error('Path snapshot changed during preparation; retry to use the new snapshot');
    if(finished||offset>=fs.statSync(indexPathFor(index)).size) {
      checkDisk();reuseMediaProperties(index,db);orderedIndexes(db);checkDisk();setMeta(db,'ready',1);db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');db.close();db=undefined;closeCached(index);fs.renameSync(stage,file);
      return {...searchIndexStatus(index),processed,elapsedMs:Math.round(performance.now()-started)};
    }
    return {ready:false,index,processed,rows,bytesRead:offset,totalBytes:fs.statSync(indexPathFor(index)).size,elapsedMs:Math.round(performance.now()-started),resumable:true};
  } finally {try{db?.close();}finally{release();}}
}

export function searchIndexStatus(index:string,countProperties=true) {
  const db=openReady(index);if(!db)return {index,ready:false};
  const rows=connections.get(index)!.rows;
  let propertiesKnown:number|null=null;
  if(countProperties){
    // Bound the covering-index probe before choosing scattered lookups or a table scan.
    const threshold=Math.min(32768,Math.floor(rows/16));
    const dense=db.query('SELECT 1 FROM files WHERE mtime IS NOT NULL LIMIT 1 OFFSET ?').get(threshold);
    const from=dense?'files':'files INDEXED BY file_modified';
    propertiesKnown=db.query(`SELECT count(*) AS n FROM ${from} WHERE size IS NOT NULL AND mtime IS NOT NULL`).get().n;
  }
  return {index,ready:true,rows,propertiesKnown,propertiesCountExact:countProperties,
    bytes:fs.statSync(searchIndexPath(index)).size,liveRevision:Number(getMeta(db,'liveRevision')),propertiesRevision:Number(getMeta(db,'propertiesRevision'))};
}

export function cachedFileProperties(index:string,p:string,includeCreated=false) {
  const db=openProperties(index);if(!db)return;
  const s=splitPath(p),created=includeCreated&&getMeta(db,'createdCursor')!==undefined?',createdMs':'';
  return db.query(`SELECT size,mtime,dir${created} FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?`).get(s.parent,s.name);
}

/** Read a coherent prepared snapshot identity without loading any path rows. */
export function preparedRevision(index:string,preview=false):{source:string;live:number;properties:string}|undefined {
  let db:Database|undefined;
  try {
    if(fs.existsSync(searchIndexPath(index)+'-journal'))return;
    db=openProperties(index,preview);if(!db)return;
    db.exec('BEGIN');
    return {source:getMeta(db,'source'),live:Number(getMeta(db,'liveRevision')),properties:getMeta(db,'propertiesRevision')};
  } catch(e) {
    if(damagedCache(e)||/SQLITE_BUSY|database (table )?is locked/i.test(String(e.message)))return;
    throw e;
  } finally {if(db?.inTransaction)db.exec('ROLLBACK');}
}

type PendingSearch={source:string;applied:number;target:number};
type JournalRow={path:string;present:number|null;tree:number;revision:number};
const SYNC_ROWS=64;
function journalTables(db:Database){
  return hasMergedChanges(db)?['changes','merged_changes','tree_barriers']:['changes'];
}
/** Pin at most one revision. Resume oversized revisions after a whole path group,
 * so each same-revision subtree reset precedes its exact descendant additions. */
function syncSlice(live:Database,index:string,after:number,partialRevision:number,partialPath:string,target:number,budget:number){
  const tables=journalTables(live);
  const columns=(t:string)=>t==='tree_barriers'?'path,NULL AS present,1 AS tree,revision':'path,present,tree,revision';
  const sample=tables.map(t=>live.query('SELECT '+columns(t)+' FROM '+t+' WHERE scope=? AND revision>? ORDER BY revision LIMIT ?').all(index,after,budget+1) as JournalRow[]);
  const order=(a:JournalRow,b:JournalRow)=>a.revision-b.revision||Buffer.compare(Buffer.from(a.path),Buffer.from(b.path));
  const rowsNeeded=sample.reduce((n,rows)=>n+rows.length,0);
  if(rowsNeeded<=budget){
    const rows=sample.flat().filter(r=>r.revision!==partialRevision||Buffer.compare(Buffer.from(r.path),Buffer.from(partialPath))>0).sort(order);
    return {rows,applied:target,partialPath:'',partialRevision:0};
  }
  // Each table contributes its first budget+1 rows. No missing row can
  // precede the earliest truncated table's final revision.
  const all=sample.flat().sort(order);
  const cutoff=all[budget].revision;
  const full=all.filter(row=>row.revision<cutoff&&(row.revision!==partialRevision||Buffer.compare(Buffer.from(row.path),Buffer.from(partialPath))>0));
  if(full.length)return {rows:full,applied:cutoff-1,partialPath:'',partialRevision:0};
  const first=Math.min(...sample.map(rows=>rows[0]?.revision??Infinity));
  const cursor=partialRevision===first?partialPath:'';
  const pages=tables.map((t,i)=>{
    const subset=sample[i].filter(row=>row.revision===first);
    if(subset.length<=budget)return subset.filter(row=>Buffer.compare(Buffer.from(row.path),Buffer.from(cursor))>0);
    // Rowid journals from earlier releases have only (scope,revision). For a
    // large tied revision, seek the primary path index instead of sorting the
    // entire revision again on every resumed page. Clustered layers include
    // their primary path in the revision index already.
    const largeRowidGroup=t==='changes'&&live.query('SELECT 1 FROM changes WHERE scope=? AND revision=? LIMIT 1 OFFSET 2048').get(index,first);
    const indexHint=largeRowidGroup?' INDEXED BY sqlite_autoindex_changes_1':'';
    return live.query('SELECT '+columns(t)+' FROM '+t+indexHint+' WHERE scope=? AND revision=? AND path>? ORDER BY path LIMIT ?').all(index,first,cursor,budget+1) as JournalRow[];
  });
  // SQLite BINARY compares UTF-8 byte sequences. JS UTF-16 ordering differs for
  // supplementary characters and would skip paths at a durable page boundary.
  const rows=pages.flat().map(row=>({row,key:Buffer.from(row.path)})).sort((a,b)=>Buffer.compare(a.key,b.key));
  const boundary=rows[budget-1]?.key;
  const selected=boundary?rows.filter(({key})=>Buffer.compare(key,boundary)<=0):rows;
  if(selected.length<rows.length)return {rows:selected.map(v=>v.row),applied:first-1,partialPath:selected.at(-1)!.row.path,partialRevision:first};
  return {rows:selected.map(v=>v.row),applied:first,partialPath:'',partialRevision:0};
}
/** budgetMs>0 bounds the wall time spent applying journal slices. Slice size adapts to the
 * measured cost per row, so one transaction never overshoots the budget by much and a
 * huge backlog is drained over many calls instead of blocking a single caller. */
export function syncSearch(index:string,interactive=false,budgetMs=0,preview=false):PendingSearch|undefined {
  const startedAt=performance.now();let sliceRows=interactive?SYNC_ROWS:2048,rowCost=0;
  const file=searchIndexPath(index);
  // A canceled disposable reader may leave a hot rollback journal. Recover in
  // a writable connection before opening the normal read-only snapshot handle.
  if(fs.existsSync(file)&&fs.existsSync(file+'-journal')){
    if(preview)return;
    closeCached(index);closeProperties(index);
    const recovery=new Database(file);
    try{tune(recovery);recovery.query('SELECT value FROM meta WHERE key=?').get('source');}finally{recovery.close();}
  }
  if(preview&&!fs.existsSync(livePath()))return;
  const current=openProperties(index,preview);if(!current||!fs.existsSync(livePath()))return;
  const source=baseStamp(index),after=Number(getMeta(current,'liveRevision'));
  const live=openLiveReadonly(preview?40:1000);
  let release:(()=>void)|undefined,db:Database|undefined;
  try {
    live.exec('BEGIN');
    const state=live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(index,source);
    if(!state||state.revision===after)return;
    const revision=state.revision;
    try{release=acquireLock(file+'.lock');}
    catch(error){if(interactive&&String(error.message).includes('another process holds'))return {source,applied:after,target:revision};throw error;}
    closeProperties(index);db=new Database(file);tune(db,preview);
    if(getMeta(db,'source')!==source)return;
    let committed=Number(getMeta(db,'liveRevision'));if(committed>=revision)return;
    const bounded=hasMergedChanges(live);
    let rowCount=getMeta(db,'rowCountVersion')==='1'?Number(getMeta(db,'indexedRows')):db.query('SELECT count(*) AS n FROM files').get().n;
    const add=inserter(db),remove=db.query('DELETE FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
    const metadata=db.query('UPDATE files SET size=?,mtime=?,dir=?,slash=CASE WHEN ?=0 THEN 0 ELSE slash END WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
    const saveCreated=creationUpdater(db);
    const previousSlash=db.query('SELECT slash FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
    // Pin the observed target in this WAL read transaction. Exact/final queries
    // finish this generation in durable chunks even while new revisions arrive.
    while(committed<revision){
      const slice=bounded?syncSlice(live,index,committed,Number(getMeta(db,'syncPartialRevision')||0),getMeta(db,'syncPartialPath')||'',revision,sliceRows):undefined;
      const sliceStarted=performance.now();
      const changes=slice?.rows??journalChanges(live,index,committed);
      let namesChanged=false;
      db.transaction(()=>{
        for(const c of changes){const s=splitPath(c.path);
          if(c.tree){const prefix=c.path.replace(/\/$/,'')+'/';db.query('DELETE FROM files WHERE parent IN (SELECT id FROM directories WHERE path>=? AND path<?)').run(prefix,prefix.slice(0,-1)+'0');const removed=directChanges(db);rowCount-=removed;namesChanged=namesChanged||removed>0;}
          if(c.present===null)continue;
          if(!c.present){remove.run(s.parent,s.name);const removed=directChanges(db);rowCount-=removed;namesChanged=namesChanged||removed>0;}
          else {const added=add(c.path);rowCount+=added;namesChanged=namesChanged||added>0;saveCreated?.run(readCreatedMs(c.path),s.parent,s.name);try{const stat=fs.statSync(c.path),directory=Number(stat.isDirectory());if(!directory&&!added&&previousSlash.get(s.parent,s.name)?.slash)namesChanged=true;metadata.run(stat.size,stat.mtimeMs,directory,directory,s.parent,s.name);}catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP','ENAMETOOLONG'].includes(e.code))throw e;}}
        }
        setMeta(db,'namesRevision',Number(getMeta(db,'namesRevision')??committed)+(namesChanged?1:0));
        setMeta(db,'liveRevision',slice?.applied??revision);
        setMeta(db,'syncPartialRevision',slice?.partialRevision??0);setMeta(db,'syncPartialPath',slice?.partialPath??'');
        setMeta(db,'propertiesRevision',Number(getMeta(db,'propertiesRevision'))+1);
        setMeta(db,'indexedRows',rowCount);
        setMeta(db,'rowCountVersion',1);
      })();
      committed=slice?.applied??revision;
      if(interactive&&committed<revision)return {source,applied:committed,target:revision};
      if(budgetMs>0&&committed<revision){
        const elapsed=performance.now()-startedAt,used=performance.now()-sliceStarted;
        if(elapsed>=budgetMs)return {source,applied:committed,target:revision};
        // Size the next slice to the time left, never below 64 or above 2048 rows.
        rowCost=Math.max(rowCost*0.5,used/Math.max(1,(changes as any[]).length));
        sliceRows=Math.max(SYNC_ROWS,Math.min(2048,Math.floor((budgetMs-elapsed)/Math.max(0.05,rowCost))));
      }
    }
  } finally {try{db?.close();}finally{live.close();release?.();}}
}

// A small, indexed head probe; recent verification never modifies this cache.
export function recentPreparedPaths(index:string):string[]{
  const db=openReady(index);if(!db)return [];
  return db.query(`SELECT d.path||f.name AS path FROM files f INDEXED BY file_modified
    CROSS JOIN directories d ON d.id=f.parent WHERE f.mtime IS NOT NULL
    ORDER BY f.mtime DESC,f.id DESC LIMIT 128`).all().map((x:any)=>x.path);
}
export function newestPreparedMtime(index:string):number|null{
  const db=openReady(index);if(!db)return null;
  return (db.query('SELECT max(mtime) AS m FROM files INDEXED BY file_modified WHERE mtime IS NOT NULL').get() as {m:number|null}|null)?.m ?? null;
}

export function recentJournalPaths(index:string):{present:string[];removed:string[]} {
  const prepared=preparedRevision(index);
  if(!prepared||!fs.existsSync(livePath()))return {present:[],removed:[]};
  const db=openLiveReadonly();
  try{
    db.exec("PRAGMA busy_timeout=50; PRAGMA cache_size=-512");
    const state=db.query('SELECT stamp,revision FROM scopes WHERE name=?').get(index);
    if(!state||state.stamp!==prepared.source||state.revision<=prepared.live)return {present:[],removed:[]};
    const last=new Map<string,{revision:number;present:number;tree:number}>();
    for(const table of journalTables(db)){
      if(table==='tree_barriers')continue;
      for(const row of db.query(`SELECT path,revision,present,tree FROM ${table} WHERE scope=? AND revision>? ORDER BY revision DESC LIMIT 96`).all(index,prepared.live)){
        if(!last.has(row.path)||last.get(row.path)!.revision<row.revision)last.set(row.path,row);
      }
    }
    const present:string[]=[],removed:string[]=[];
    for(const [p,row] of last)if(row.present)present.push(p);else if(!row.tree)removed.push(p);
    return {present,removed};
  }finally{db.close();}
}

export function creationUpdater(db:Database) {
  if(getMeta(db,'createdCursor')===undefined)return;
  return db.query('UPDATE files SET createdMs=? WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
}

async function indexCreation(index:string,maxFiles:number,seconds:number) {
  if(process.platform!=='darwin')throw new Error('Native creation-date collection is only available on macOS');
  if(!Number.isSafeInteger(maxFiles)||maxFiles<1||maxFiles>10000||!Number.isFinite(seconds)||seconds<=0||seconds>300)throw new Error('Invalid creation-date budget');
  const start=performance.now(),source=baseStamp(index),ready=openReady(index);
  if(!ready)throw new Error(`Prepare the current lookup first: fe prepare --index ${index}`);
  const cursor=(db:Database)=>Number(getMeta(db,'createdCursor')??0);
  const more=(db:Database)=>!!db.query('SELECT 1 FROM files WHERE id>? LIMIT 1').get(cursor(db));
  const summary=(inspected:number,unknown:number,pending:boolean)=>({index,created:true,inspected,unknown,pending,elapsedMs:Math.round(performance.now()-start)});
  if(getMeta(ready,'createdCursor')!==undefined&&!more(ready))return summary(0,0,false);
  const disk=fs.statfsSync(INDEX_DIR);
  searchByteBudget(disk.bavail*disk.bsize,fs.statSync(searchIndexPath(index)).size);
  const file=searchIndexPath(index),release=acquireLock(file+'.lock');
  let db:Database|undefined,inspected=0,unknown=0,processed=0;
  try {
    closeProperties(index);db=new Database(file,{create:false});tune(db);
    const current=()=>{if(baseStamp(index)!==source||getMeta(db!,'source')!==source)throw new Error('Path snapshot changed during creation-date preparation; retry with the current lookup');};
    current();
    if(getMeta(db,'createdCursor')===undefined)db.transaction(()=>{
      // NULL means not checked; zero means no usable creation date was returned.
      db!.exec('ALTER TABLE files ADD COLUMN createdMs REAL');
      setMeta(db!,'createdCursor',0);setMeta(db!,'propertiesRevision',Number(getMeta(db!,'propertiesRevision'))+1);
    })();
    const read=db.query(`SELECT f.id,${FULL} AS path,f.createdMs FROM files f JOIN directories d ON d.id=f.parent WHERE f.id>? ORDER BY f.id LIMIT ?`);
    const update=db.query('UPDATE files SET createdMs=? WHERE id=? AND createdMs IS NULL');
    const commit=db.transaction((batch:{id:number;value:number}[],last:number)=>{
      current();for(const row of batch)update.run(row.value,row.id);
      setMeta(db!,'createdCursor',last);
      if(batch.length)setMeta(db!,'propertiesRevision',Number(getMeta(db!,'propertiesRevision'))+1);
    });
    while(processed<maxFiles&&performance.now()-start<seconds*1000){
      const next=read.all(cursor(db),Math.min(maxFiles-processed,128)),batch:{id:number;value:number}[]=[];
      let last:number|undefined;
      for(const row of next){
        if(performance.now()-start>=seconds*1000)break;
        if(row.createdMs===null){
          const value=readCreatedMs(row.path);batch.push({id:row.id,value});inspected++;if(!value)unknown++;
        }
        last=row.id;processed++;
      }
      if(last===undefined)break;
      commit(batch,last);
      if(next.length<128)break;
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
    return summary(inspected,unknown,more(db));
  } finally {try{db?.close();}finally{release();}}
}

export async function indexProperties(index:string,maxFiles=10000,seconds=60,created=false) {
  if(created)return indexCreation(index,maxFiles,seconds);
  if(!openReady(index)){const result=await prepareSearch(index,seconds);if(!result.ready)return {...result,propertiesPending:true};}
  syncSearch(index);
  const file=searchIndexPath(index),release=acquireLock(file+'.lock');const db=new Database(file);tune(db);
  const start=performance.now();let inspected=0,failed=0;
  try {
    const rows=db.query(`SELECT f.id,${FULL} AS path FROM files f JOIN directories d ON d.id=f.parent WHERE f.size IS NULL AND f.mtime IS NULL AND f.dir IS NULL LIMIT ?`).all(maxFiles);
    const update=db.query('UPDATE files SET size=?,mtime=?,dir=? WHERE id=?');
    const pending:{id:number;size:number|null;mtime:number|null;dir:number}[]=[];
    const commit=()=>{if(!pending.length)return;db.transaction(()=>{for(const r of pending)update.run(r.size,r.mtime,r.dir,r.id);setMeta(db,'propertiesRevision',Number(getMeta(db,'propertiesRevision'))+1);})();pending.length=0;};
    for(const r of rows){if(performance.now()-start>seconds*1000)break;
      try {const stat=fs.statSync(r.path);pending.push({id:r.id,size:stat.size,mtime:stat.mtimeMs,dir:Number(stat.isDirectory())});}
      catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP'].includes(e.code))throw e;failed++;pending.push({id:r.id,size:null,mtime:null,dir:-1});}
      inspected++;if(pending.length>=128){commit();await new Promise<void>(r=>setImmediate(r));}
    }
    commit();
    const unknown=db.query('SELECT count(*) AS n FROM files WHERE size IS NULL OR mtime IS NULL').get().n;
    const remaining=db.query('SELECT count(*) AS n FROM files WHERE size IS NULL AND mtime IS NULL AND dir IS NULL').get().n;
    return {index,inspected,failed,unknown,pending:remaining,elapsedMs:Math.round(performance.now()-start)};
  } finally {db.close();release();}
}

function termGroups(pq:ParsedQuery) {return pq.fuzzy.map(t=>t.startsWith("'")?[t.slice(1)]:t.split('|').filter(Boolean));}
function matcher(pq:ParsedQuery) {
  return queryMatcher(pq);
}

// TEMP lives only in RAM. Keep at most two million integer IDs per connection;
// reserve one million before building, and never evict a set used by this query.
function cachedSet(index:string,sql:string,args:any[],active:Set<string>):RowSet|undefined {
  const c=connections.get(index)!,key=JSON.stringify([sql,args]);
  if(c.sets.has(key)){
    const hit=c.sets.get(key);c.sets.delete(key);c.sets.set(key,hit!);
    if(hit){active.add(hit.table);return hit;}return;
  }
  const rows=()=>[...c.sets.values()].reduce((n,s)=>n+(s?.count||0),0);
  for(const [k,s] of c.sets){
    if(rows()<=1000000&&c.sets.size<64)break;
    if(s&&active.has(s.table))continue;
    if(s)c.db.exec('DROP TABLE temp.'+s.table);c.sets.delete(k);
  }
  if(rows()>1000000||c.sets.size>=64)return;
  const table='fe_rows_'+(++c.sequence);
  c.db.exec('CREATE TEMP TABLE '+table+'(id INTEGER PRIMARY KEY)');
  try {
    c.db.query('INSERT INTO temp.'+table+' '+sql+' LIMIT 1000001').run(...args);
    const count=directChanges(c.db);
    if(count>1000000){c.db.exec('DROP TABLE temp.'+table);c.sets.set(key,null);return;}
    const value={table,count};c.sets.set(key,value);active.add(table);return value;
  }catch(e){c.db.exec('DROP TABLE IF EXISTS temp.'+table);throw e;}
}

// A literal directory prefix already identifies a contiguous index range.
function scopedFolder(pq:ParsedQuery) {
  return pq.constraints.find(c=>c.field==='folder'&&c.prefix&&!c.negate&&c.literal&&c.literal!=='/');
}
export function localPropertyQuery(pq:ParsedQuery) {
  return !!scopedFolder(pq)&&!pq.dcFilter&&!!(pq.sizeFilter||pq.dmFilter||['big','small','new','old'].includes(pq.sort||''));
}

// Complete the whole small candidate set before filtering, ordering or paging.
// Only metadata is read. No index writes, directory walks or final symlink traversal.
function scopedProperties(db:Database,from:string,args:any[],size:boolean,date:boolean) {
  const max=1024;
  const rows=db.query('SELECT f.id,'+FULL+' AS path,f.size,f.mtime,f.dir'+from+' LIMIT ?')
    .all(...args,max+1) as {id:number;path:string;size:number|null;mtime:number|null;dir:number|null}[];
  if(rows.length>max)return;
  let changed=false;
  for(const row of rows){
    if((!size||row.size!=null)&&(!date||row.mtime!=null))continue;
    if(!row.path.startsWith('/')||/^\/(?:Volumes|Network|net|home|automount|dev|proc|sys)\//i.test(row.path)||
       /\/Library\/(?:CloudStorage|Mobile Documents)\//i.test(row.path))continue;
    try{
      const stat=fs.lstatSync(row.path.replace(/\/$/,''));
      if(!stat.isFile()&&!stat.isDirectory())continue;
      row.size=stat.size;row.mtime=stat.mtimeMs;row.dir=Number(stat.isDirectory());changed=true;
    } catch { /* Missing properties remain unknown and are reported in coverage. */ }
  }
  if(!changed)return;
  const data=JSON.stringify(rows.map(r=>[r.id,r.size,r.mtime,r.dir]));
  return {data,count:rows.length,digest:':local:'+createHash('sha256').update(data).digest('hex').slice(0,20)};
}

function sqlPredicate(pq:ParsedQuery,db:Database,index:string,preview=false) {
  const args:any[]=[],parts:string[]=[],active=new Set<string>();
  let omittedSet:RowSet|undefined,baseTotal:number|undefined,baseCounter:(()=>number)|undefined;
  const context=connections.get(index)!;
  const legacy=getMeta(db,'version')==='2';
  const folder=scopedFolder(pq);
  const prefix=folder?.literal?.toLowerCase();
  // A home or volume root can span millions of folders: keep the general
  // planner, including selective filename seeds, for wide ranges.
  const localRange=!!prefix&&!(legacy&&/[^\x00-\x7f]/.test(prefix))&&getMeta(db,'ordered')==='1'&&
    !db.query('SELECT 1 FROM directories WHERE pathKey>=? AND pathKey<? LIMIT 1 OFFSET 16384').get(prefix,prefix.slice(0,-1)+'0');
  const seed=(table:'names_fts'|'directories_fts',quoted:string)=>{
    if(localRange)return false;
    const key=table+quoted;let use=context.seeds.get(key);
    const cap=Math.min(100000,Math.max(10000,Math.floor(context.rows/100)));
    if(use===undefined){use=db.query(`SELECT count(*) AS n FROM (SELECT rowid FROM ${table} WHERE ${table} MATCH ? LIMIT ?)`).get(quoted,cap+1).n<=cap;if(context.seeds.size>=256)context.seeds.delete(context.seeds.keys().next().value!);context.seeds.set(key,use!);}
    return use;
  };
  if(pq.favorites){
    if(!pq.favorites.length)parts.push('0');
    else {
      args.push(JSON.stringify(pq.favorites.map(p=>{const s=splitPath(p);return {parent:s.parent,name:s.name};})));
      parts.push("f.id IN (SELECT fav.id FROM json_each(?) saved JOIN directories folder ON folder.path=json_extract(saved.value,'$.parent') JOIN files fav ON fav.parent=folder.id AND fav.name=json_extract(saved.value,'$.name'))");
    }
  }
  const rules=omissionRules(pq.omit||[]);
  const exclusions:string[]=[],excludeArgs:any[]=[];
  if(rules.length){
    excludeArgs.push([...new Set(rules.map(r=>'"'+r.term+'"'))].join(' OR '),...rules.map(r=>r.glob));
    exclusions.push('f.parent IN (SELECT id FROM directories WHERE id IN (SELECT rowid FROM directories_fts WHERE directories_fts MATCH ?) AND ('+rules.map(()=> 'pathKey GLOB ?').join(' OR ')+'))');
  }
  if(pq.omit?.includes('noise')){
    // Apply filename artifacts to the matched rows, never build a global
    // noise-ID set by scanning millions of unrelated indexed filenames.
    parts.push('NOT ('+[...NOISE_NAMES,...NOISE_SUFFIXES].map(()=> 'f.nameKey GLOB ?').join(' OR ')+')');
    args.push(...NOISE_NAMES,...NOISE_SUFFIXES.map(s=>'*'+s.toLowerCase()));
  }
  if(pq.omit?.includes('hidden'))exclusions.push("(f.nameKey GLOB '.*' OR f.parent IN (SELECT id FROM directories WHERE pathKey GLOB '*/.*'))");
  const literal=(text:string,exact=pq.matchCase??smartCase(text),alreadySeeded=false):string=>{
    const folded=text.toLowerCase(),unicode=/[^\x00-\x7f]/.test(text),normalize=exact&&unicode,legacyUnicode=legacy&&unicode,field=exact?(normalize?'fe_nfc(d.path || f.name)':'d.path || f.name'):(legacyUnicode?'fe_nfc(d.pathKey || f.nameKey)':'d.pathKey || f.nameKey');
    if(nameText(pq,text)){
      const name=exact?(normalize?'fe_nfc(f.name)':'f.name'):(legacyUnicode?'fe_nfc(f.nameKey)':'f.nameKey');
      const quoted='"'+folded.replace(/"/g,'""')+'"';
      const useFts=!alreadySeeded&&!legacyUnicode&&[...folded].length>=3&&seed('names_fts',quoted);
      if(useFts)args.push(quoted);
      args.push(exact?text:folded);
      return (useFts?'f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND ':'')+`instr(${name},?)>0`;
    }
    if(preview||localRange){
      const term=folded.split('/').filter(s=>[...s].length>=3).sort((a,b)=>b.length-a.length)[0];
      let pre='';
      if(term&&!legacyUnicode){const quoted='"'+term.replace(/"/g,'""')+'"';if(seed('names_fts',quoted)&&seed('directories_fts',quoted)){args.push(quoted,quoted);pre='(f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) OR f.parent IN (SELECT rowid FROM directories_fts WHERE directories_fts MATCH ?)) AND ';}}
      args.push(exact?text:folded);return pre+`instr(${field},?)>0`;
    }
    if(!text.includes('/')) {
      const needle=exact?text:folded,nameField=exact?(normalize?'fe_nfc(f.name)':'f.name'):(legacyUnicode?'fe_nfc(f.nameKey)':'f.nameKey'),parentField=exact?(normalize?'fe_nfc(path)':'path'):(legacyUnicode?'fe_nfc(pathKey)':'pathKey');
      const quoted='"'+folded.replace(/"/g,'""')+'"',useFts=!legacyUnicode&&[...folded].length>=3;
      const directoryFts=useFts&&seed('directories_fts',quoted);
      const directorySql=`SELECT id FROM directories WHERE ${directoryFts?'id IN (SELECT rowid FROM directories_fts WHERE directories_fts MATCH ?) AND ':''}instr(${parentField},?)>0`;
      const directoryArgs=directoryFts?[quoted,needle]:[needle];
      const cacheKey=JSON.stringify([text,exact]);let directories=context.directoryCounts.get(cacheKey);
      if(directories===undefined){
        if(!directoryFts&&!exact){const r=db.query(`SELECT count(*) AS total,coalesce(sum(instr(${parentField},?)>0),0) AS n FROM directories INDEXED BY directory_names`).get(needle);directories=r.n;context.directories=r.total;}
        else directories=db.query(`SELECT count(*) AS n FROM (${directorySql})`).get(...directoryArgs).n;
        if(context.directoryCounts.size>=256)context.directoryCounts.delete(context.directoryCounts.keys().next().value!);context.directoryCounts.set(cacheKey,directories!);
      }
      const single=pq.fuzzy.length===1&&termGroups(pq)[0].length===1&&!pq.constraints.length&&pq.favorites===undefined&&!pq.omit?.includes('noise');
      if(directories===context.directories&&directories>0){if(single)baseTotal=context.rows;return '1';}
      if(!exact&&!legacyUnicode&&context.directories>0&&directories>context.directories/2&&(context.directories-directories)*context.rows/context.directories<=1000000){
        const missing=cachedSet(index,'SELECT f.id FROM directories v CROSS JOIN files f INDEXED BY parent_names ON f.parent=v.id WHERE instr(v.pathKey,?)=0 AND instr(f.nameKey,?)=0',[needle,needle],active);
        if(missing){if(single)baseTotal=context.rows-missing.count;return 'f.id NOT IN (SELECT id FROM temp.'+missing.table+')';}
      }
      if(single&&!exact&&!legacyUnicode&&context.directories>0&&directories>context.directories/10){
        baseCounter=()=>context.rows-db.query('SELECT count(*) AS n FROM directories v CROSS JOIN files f INDEXED BY parent_names ON f.parent=v.id WHERE instr(v.pathKey,?)=0 AND instr(f.nameKey,?)=0').get(needle,needle).n;
      }
      const nameFts=useFts&&seed('names_fts',quoted);
      const nameSql=(nameFts?'f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND ':'')+`instr(${nameField},?)>0`;
      args.push(...(nameFts?[quoted,needle]:[needle]));
      if(!directories)return '('+nameSql+')';
      if(directories>10000){
        const inverse=context.directories>0&&directories>context.directories/2;
        const set=cachedSet(index,inverse?`SELECT id FROM directories WHERE instr(${parentField},?)=0`:directorySql,inverse?[needle]:directoryArgs,active);
        if(set)return '(('+nameSql+') OR f.parent '+(inverse?'NOT IN':'IN')+' (SELECT id FROM temp.'+set.table+'))';
      }
      args.push(...directoryArgs);return '(('+nameSql+') OR f.parent IN ('+directorySql+'))';
    }
    const ftsTerm=text.includes('/')?text.split('/').filter(s=>[...s].length>=3).sort((a,b)=>b.length-a.length)[0]:text;
    let pre='';
    if(!legacyUnicode&&ftsTerm&&[...ftsTerm].length>=3){const quoted='"'+ftsTerm.toLowerCase().replace(/"/g,'""')+'"';if(seed('names_fts',quoted)&&seed('directories_fts',quoted)){args.push(quoted,quoted);pre='(f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) OR f.parent IN (SELECT rowid FROM directories_fts WHERE directories_fts MATCH ?))';}}
    args.push(exact?text:folded);
    return (pre?pre+' AND ':'')+`instr(${field},?)>0`;
  };
  const word=(text:string,field:string,exact:boolean)=>{args.push(text,Number(exact));return `fe_word(${field},?,?)=1`;};
  const union=!!pq.contentCandidates?.length,termStart=parts.length,groups=termGroups(pq);
  const nameGroups=groups.filter(group=>group.length>0&&group.length<=8&&group.every(t=>nameText(pq,t)&&
    [...t.toLowerCase()].length>=3&&!(legacy&&/[^\x00-\x7f]/.test(t)))).slice(0,8);
  const nameSeed=nameGroups.length>1?nameGroups.map(group=>'('+group.map(t=>'"'+t.toLowerCase().replace(/"/g,'""')+'"').join(' OR ')+')').join(' AND '):undefined;
  const seededNames=!!nameSeed&&seed('names_fts',nameSeed);
  if(seededNames){parts.push('f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?)');args.push(nameSeed);}
  for(const group of groups)parts.push('('+group.map(t=>{let test=literal(t,undefined,seededNames);if(pq.wholeWord)test+=' AND '+word(t,nameText(pq,t)?'f.name':FULL,pq.matchCase??smartCase(t));return '('+test+')';}).join(' OR ')+')');
  const hasExtIndex=getMeta(db,'extIndexed')==='1';
  const addConstraint=(c:ParsedQuery['constraints'][number])=>{
    if(c.suffixes){
      const simpleExts=hasExtIndex&&c.suffixes.length>0&&c.suffixes.every(s=>s.startsWith('.')&&!s.slice(1).includes('.'));
      if(simpleExts){
        const exts=[...new Set(c.suffixes.map(s=>s.slice(1).toLowerCase()))];
        args.push(...exts);
        parts.push(exts.length===1?`(${FILE_EXT_EXPR})=?`:`(${FILE_EXT_EXPR}) IN (${exts.map(()=>'?').join(',')})`);
      }else{
        const seeded=parts.some(p=>p.includes('names_fts')||p.includes('directories_fts'));
        const suffixes=c.suffixes.map(s=>{let pre='';const quoted='"'+s.replace(/"/g,'""')+'"';if(!seeded&&[...s].length>=3&&seed('names_fts',quoted)){args.push(quoted);pre='f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND ';}args.push('*'+s);return '('+pre+'f.nameKey GLOB ?)';});
        parts.push('('+suffixes.join(' OR ')+')');
      }
    }
    else if(c.literal!==undefined){
      let test:string;
      if(c.field==='folder'){
        const exact=pq.matchCase===true,value=exact?c.literal:c.literal.toLowerCase();
        if(c===folder&&localRange&&exact){
          const folded=value.toLowerCase();
          args.push(folded,folded.slice(0,-1)+'0',value);
          test='f.parent IN (SELECT id FROM directories WHERE pathKey>=? AND pathKey<? AND instr(fe_nfc(path),?)=1)';
        }
        else if(c.prefix&&!exact&&!(legacy&&/[^\x00-\x7f]/.test(value))){args.push(value,value.slice(0,-1)+'0');test='f.parent IN (SELECT id FROM directories WHERE pathKey>=? AND pathKey<?)';}
        else {args.push(value);test=`f.parent IN (SELECT id FROM directories WHERE instr(${exact?'fe_nfc(path)':legacy? 'fe_nfc(pathKey)':'pathKey'},?)${c.prefix?'=1':'>0'})`;}
      }else if(c.field==='name'){
        const value=c.literal.toLowerCase(),legacyUnicode=legacy&&/[^\x00-\x7f]/.test(value),useFts=!legacyUnicode&&[...value].length>=3&&seed('names_fts','"'+value.replace(/"/g,'""')+'"');
        if(useFts)args.push('"'+value.replace(/"/g,'""')+'"');
        args.push(pq.matchCase===true?c.literal:value);test=(useFts?'f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND ':'')+`instr(${pq.matchCase===true?'fe_nfc(f.name)':legacyUnicode?'fe_nfc(f.nameKey)':'f.nameKey'},?)>0`;
      }else test=literal(c.literal,pq.matchCase??false);
      if(pq.wholeWord&&c.field!=='folder')test+=' AND '+word(c.literal,c.field==='name'||nameText(pq,c.literal)?'f.name':FULL,pq.matchCase??false);
      parts.push(c.negate?'NOT ('+test+')':'('+test+')');
    }
    else if(c.glob!==undefined){
      const pat=c.glob;
      const chunks=pat.split(/[*?\/]+/).filter(s=>[...s].length>=3).sort((a,b)=>b.length-a.length);
      let pre='';
      if(chunks.length){
        const quoted='"'+chunks[0].replace(/"/g,'""')+'"';
        if(c.field==='name'&&seed('names_fts',quoted)){args.push(quoted);pre='f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND ';}
      }
      const target=c.field==='name'?'f.nameKey':'(d.pathKey || f.nameKey)';
      args.push(pat);
      const test=`(${pre}${target} GLOB ?)`;
      parts.push(c.negate?'NOT '+test:test);
    }
    else if(c.alternatives)parts.push('('+c.alternatives.map(t=>'('+literal(t,pq.matchCase??false)+')').join(' OR ')+')');
    else if(c.entry)parts.push(c.entry==='folder'?'f.slash=1':'f.slash=0');
    else if(c.special==='empty')parts.push("(f.slash=0 OR NOT EXISTS (SELECT 1 FROM directories child JOIN files x ON x.parent=child.id WHERE child.path=d.path||f.name||'/'))");
    else if(c.special==='dupe')parts.push('EXISTS (SELECT 1 FROM files same INDEXED BY file_names WHERE same.nameKey=f.nameKey AND same.id<>f.id)');
    else throw new Error('Unsupported indexed constraint');
  };
  if(union){
    for(const c of pq.constraints.filter(unionTextConstraint))addConstraint(c);
    const nameClause=parts.splice(termStart).join(' AND ')||'1';
    parts.push("(("+nameClause+") OR f.id IN (SELECT doc.id FROM json_each(?) hit JOIN directories parent ON parent.path=json_extract(hit.value,'$.parent') JOIN files doc ON doc.parent=parent.id AND doc.name=json_extract(hit.value,'$.name')))");
    args.push(JSON.stringify(pq.contentCandidates!.map(splitPath)));
    baseTotal=undefined;baseCounter=undefined;
  }
  for(const c of pq.constraints)if(!union||!unionTextConstraint(c))addConstraint(c);
  const baseSql=parts.filter(p=>p.replace(/[()\s]/g,'')!=='1').join(' AND ')||'1',baseArgs=[...args];
  if(!pq.fuzzy.length&&!pq.constraints.length&&pq.favorites===undefined&&!pq.omit?.includes('noise'))baseTotal=context.rows;
  if(exclusions.length){
    const excluded=exclusions.join(' OR ');
    if(preview||localRange){
      if(rules.length){parts.push('NOT ('+rules.map(()=> 'd.pathKey GLOB ?').join(' OR ')+')');args.push(...rules.map(r=>r.glob));}
      if(pq.omit?.includes('hidden'))parts.push("NOT (f.nameKey GLOB '.*' OR d.pathKey GLOB '*/.*')");
    }else {
    omittedSet=cachedSet(index,'SELECT f.id FROM files f WHERE '+excluded,excludeArgs,active);
    if(omittedSet)parts.push('f.id NOT IN (SELECT id FROM temp.'+omittedSet.table+')');
    else {parts.push('NOT ('+excluded+')');args.push(...excludeArgs);baseTotal=undefined;baseCounter=undefined;}
    }
  }
  return {localRange,sql:parts.filter(p=>p.replace(/[()\s]/g,'')!=='1').join(' AND ')||'1',args,baseSql,baseArgs,baseTotal,baseCounter,omittedSet};
}

// Merge a bounded, verified prefix with the existing indexed order. Removed
// duplicate IDs are excluded on every subsequent page, even those far beyond
// the head, so a newly verified old record does not show up twice.
function recentPage(db:Database,total:number,limit:number,offset:number,extra:RecentCandidates){
  const query=(count:number,skip:number,reverse=false,exclude:number[]=[])=>{
    if(count<=0)return [];
    const direction=reverse?'ASC':'DESC';
    const where=exclude.length?' WHERE f.id NOT IN ('+exclude.map(()=>'?').join(',')+')':'';
    const rows=db.query(`SELECT f.id,${FULL} AS path,f.size,f.mtime,f.dir
      FROM (SELECT f.id FROM files f INDEXED BY file_modified${where}
        ORDER BY f.mtime ${direction},f.id ${direction} LIMIT ? OFFSET ?) page
      JOIN files f ON f.id=page.id JOIN directories d ON d.id=f.parent
      ORDER BY f.mtime ${direction},f.id ${direction}`).all(...exclude,count,skip) as any[];
    return reverse?rows.reverse():rows;
  };
  const head=extra.rows.length||extra.removed.length?query(384,0):[];
  const boundary=head.length===384?(head.at(-1).mtime??-Infinity):-Infinity;
  const old=db.query('SELECT id,mtime,size FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?');
  const added=extra.rows.filter(r=>r.mtime>=boundary).flatMap(r=>{
    const p=splitPath(r.path),hit=old.get(p.parent,p.name);
    return hit?.mtime===r.mtime&&hit.size===r.size?[]:[{...r,id:hit?.id??null}];
  });
  const removed=extra.removed.flatMap(p=>{
    const s=splitPath(p),hit=old.get(s.parent,s.name);
    return hit?[hit.id]:[];
  });
  const skipped=new Set([...removed,...added.flatMap(r=>r.id===null?[]:[r.id])]),exclude=[...skipped];
  // Every overlay hit is at or above the indexed prefix boundary, including
  // ties with older saved rows. Preserve the base order within ties.
  const prefix=[...added,...head.filter(r=>!skipped.has(r.id))].sort((a,b)=>(b.mtime??-Infinity)-(a.mtime??-Infinity));
  const expanded=total+added.length-exclude.length;
  const rows=prefix.slice(offset,offset+limit);
  const baseLength=total-exclude.length;
  const baseOffset=Math.max(head.length-head.filter(r=>skipped.has(r.id)).length,offset-added.length);
  const count=Math.min(limit-rows.length,Math.max(0,baseLength-baseOffset));
  const reverse=baseOffset>baseLength/2;
  rows.push(...query(count,reverse?Math.max(0,baseLength-baseOffset-count):baseOffset,reverse,exclude));
  const digest=added.length||removed.length?':recent:'+createHash('sha256').update(JSON.stringify([added,removed])).digest('hex').slice(0,16):'';
  return {paths:rows.map(r=>r.path),properties:rows.map(({id,...row})=>row),offset,
    nextOffset:offset+rows.length<expanded?offset+rows.length:null,complete:false,
    coverage:{indexed:total,matched:expanded,metadataUnknown:null},
    warnings:[`Newest dates include only saved properties and bounded recent metadata checks (${extra.spotlight} Spotlight, ${extra.fallback} local candidates). They may be incomplete.`,
      'Configured exclusions and file permissions apply.'],digest};
}

export function searchPrepared(index:string,pq:ParsedQuery,limit:number,offset:number,preview=false,recent?:RecentCandidates,options:{previous?:boolean}={}) {
  if(options.previous&&pq.dcFilter)return;
  const key=options.previous?previousKey(index):index;
  const db=options.previous?openPrevious(index,preview):openReady(index,false,preview);if(!db)return;
  db.exec('BEGIN');
  try {
  const source=getMeta(db,'source'),current=baseStamp(index);
  if(options.previous?source===current:source!==current)return;
  // A cold, on-disk count can be slower than streaming. While the replacement
  // is building, use the previous lookup for a bounded first page, not an exact count.
  const bounded=options.previous&&offset===0&&!pq.contentCandidates?.length&&!pq.constraints.some(c=>c.special)&&fs.existsSync(searchIndexPath(index)+'.building');
  const sample=bounded?lookupCandidates(db,pq,limit,offset,true):undefined;
  const result=sample?{paths:sample.paths,properties:sample.properties,offset,nextOffset:null,snapshotId:`${source}:previous:bounded`,
    snapshot:true,complete:false,coverage:{indexed:connections.get(key)!.rows,matched:sample.paths.length,metadataUnknown:null},
    engine:'sqlite-trigram',warnings:['Only a bounded page is shown while the new lookup is preparing.','Configured exclusions and file permissions apply.']}
    :preparedPage(index,key,db,source,pq,limit,offset,preview,options.previous?undefined:recent);
  if(!options.previous)return result;
  // Live journal syncs keep updating it after its snapshot, so its own mtime is the better age.
  const builtAt=new Date(fs.statSync(searchIndexPath(index)).mtimeMs);
  return {...result,complete:false,stale:true,previous:{source,builtAt:builtAt.toISOString()},
    warnings:[`Showing the lookup from ${builtAt.toLocaleString()}; the new snapshot is being prepared.`,...result.warnings]};
  } catch(e) {
    try {if(db.inTransaction)db.exec('ROLLBACK');}finally{closeCached(key);}
    throw e;
  } finally {
    // The main database is read-only; commit only the bounded TEMP cache changes.
    if(connections.get(key)?.db===db&&db.inTransaction)db.exec('COMMIT');
  }
}
function preparedPage(index:string,key:string,db:Database,source:string,pq:ParsedQuery,limit:number,offset:number,preview:boolean,recent?:RecentCandidates) {
  const liveRevision=getMeta(db,'liveRevision'),propertiesRevision=getMeta(db,'propertiesRevision');
  const context=connections.get(key)!,revision=`${source}:${getMeta(db,'namesRevision')??liveRevision}`;
  const observedRevision=`${source}:${liveRevision}:${propertiesRevision}`,s=fs.statSync(searchIndexPath(index)),fileStamp=`${s.mtimeMs}:${s.size}`;
  // Unversioned external edits are conservatively treated as membership changes.
  if(context.revision!==revision||(context.fileStamp!==fileStamp&&context.observedRevision===observedRevision)){
    const stored=getMeta(db,'indexedRows');
    context.rows=getMeta(db,'rowCountVersion')==='1'&&/^\d+$/.test(stored??'')?Number(stored):db.query('SELECT count(*) AS n FROM files').get().n;
    context.directories=-1;
    for(const set of context.sets.values())if(set)db.exec('DROP TABLE temp.'+set.table);
    context.directoryCounts.clear();context.counts.clear();context.sets.clear();context.seeds.clear();context.apps=undefined;context.revision=revision;
  } else if(context.propertiesRevision!==propertiesRevision){
    for(const [key,value] of context.counts)if(value.properties)context.counts.delete(key);
  }
  context.propertiesRevision=propertiesRevision;context.observedRevision=observedRevision;context.fileStamp=fileStamp;
  const usesCreated=!!pq.dcFilter;
  if(usesCreated&&getMeta(db,'createdCursor')===undefined)throw new Error(`Creation dates are not indexed; run fe properties --created --index ${index}`);
  if(recent&&!preview&&!usesCreated){
    const {digest,...result}=recentPage(db,context.rows,limit,offset,recent);
    return {...result,[preparedFileStamp]:JSON.stringify([s.mtimeMs,s.size,context.inode]),
      snapshotId:`${source}:${liveRevision}:${propertiesRevision}:0${digest}`,snapshot:true,engine:'sqlite-trigram'};
  }
  preview=preview&&offset===0&&pq.favorites===undefined;
  const plan=sqlPredicate(pq,db,key,preview);
  const range=plan.localRange;
  const base=' FROM files f'+(range?' INDEXED BY parent_names':'');
  let from=base+' JOIN directories d ON d.id=f.parent WHERE '+plan.sql;
  const usesSize=!!pq.sizeFilter||pq.sort==='big'||pq.sort==='small',usesDate=!!pq.dmFilter||pq.sort==='new'||pq.sort==='old';
  const empty=pq.constraints.some(c=>c.special==='empty');
  const local=range&&localPropertyQuery(pq)?scopedProperties(db,from,plan.args,usesSize||empty,usesDate):undefined;
  if(local){
    // Reuse the normal SQL predicates, relevance scores and tie breakers.
    // These IDs already satisfy all non-property constraints.
    from=" FROM (SELECT b.id,b.parent,b.name,b.nameKey,b.slash,json_extract(j.value,'$[1]') AS size,"+
      "json_extract(j.value,'$[2]') AS mtime,json_extract(j.value,'$[3]') AS dir"+
      " FROM json_each(?) j CROSS JOIN files b ON b.id=json_extract(j.value,'$[0]')) f JOIN directories d ON d.id=f.parent WHERE 1";
    plan.args=[local.data];
  }
  const needsDirectories=!!local||/\bd\./.test(plan.sql),countFrom=needsDirectories?from:base+' WHERE '+plan.sql;
  const known=[...(usesSize?['f.size IS NOT NULL']:empty?['(f.slash=1 OR f.size IS NOT NULL)']:[]),...(usesDate?['f.mtime IS NOT NULL']:[]),...(usesCreated?['f.createdMs IS NOT NULL AND f.createdMs<>0']:[])].join(' AND ')||'1';
  const total=()=>{
    if(local)return local.count;
    const base=plan.baseTotal??plan.baseCounter?.();
    if(base===undefined)return plan.sql==='1'?context.rows:db.query('SELECT count(*) AS n'+countFrom).get(...plan.args).n;
    if(!plan.omittedSet)return base;
    const excluded=plan.baseSql==='1'?plan.omittedSet.count:db.query(`SELECT count(*) AS n FROM temp.${plan.omittedSet.table} excluded CROSS JOIN files f ON f.id=excluded.id${/\bd\./.test(plan.baseSql)?' JOIN directories d ON d.id=f.parent':''} WHERE ${plan.baseSql}`).get(...plan.baseArgs).n;
    return base-excluded;
  };
  const filters:string[]=empty?['(f.slash=1 OR f.size=0)']:[],args=[...plan.args];
  if(pq.sizeFilter){
    const op=pq.sizeFilter.op;
    if(op==='range'){filters.push('f.size BETWEEN ? AND ?');args.push(pq.sizeFilter.bytes,pq.sizeFilter.maxBytes);}
    else {const sqlOp=({'<':'<','>':'>','<=':'<=','>=':'>=','=':'='} as Record<string,string>)[op];if(!sqlOp)throw new Error('Invalid size operator');filters.push(`f.size ${sqlOp} ?`);args.push(pq.sizeFilter.bytes);}
  }
  const timeBucket=pq.dmFilter||pq.dcFilter?Math.floor(Date.now()/60000)*60000:0;
  if(pq.dmFilter){
    filters.push(pq.dmFilter.older?'f.mtime<=?':'f.mtime>=?');
    args.push(dmCutoff(pq.dmFilter,timeBucket));
  }
  if(pq.dcFilter){
    filters.push(pq.dcFilter.older?'f.createdMs<>0 AND f.createdMs<=?':'f.createdMs<>0 AND f.createdMs>=?');
    args.push(dmCutoff(pq.dcFilter,timeBucket));
  }
  const filtered=from+(filters.length?' AND '+filters.join(' AND '):'');
  const countKey=local?local.digest:JSON.stringify([plan.sql,plan.args,known,pq.sizeFilter,pq.dmFilter,timeBucket,...(pq.dcFilter?[pq.dcFilter]:[])]);
  let coverage=local?undefined:context.counts.get(countKey);
  // Small scopes count cheaply; avoid disk writes on their interactive path.
  const durableKey=!local&&context.rows>=100000&&!pq.contentCandidates?.length?countCacheKey([s.dev,context.inode,s.mtimeMs,s.size,source,liveRevision,propertiesRevision],
    [pq.fuzzy,pq.constraints,pq.matchCase,pq.wholeWord,pq.omit,pq.favorites,pq.sizeFilter,pq.dmFilter,usesSize,usesDate,timeBucket,...(namesOnly(pq)?['names']:[]),...(pq.dcFilter?[pq.dcFilter]:[])]):undefined;
  if(!coverage&&!preview&&durableKey){coverage=readExactCounts(index,durableKey);if(coverage){if(context.counts.size>=512)context.counts.delete(context.counts.keys().next().value!);context.counts.set(countKey,coverage);}}
  if(!coverage&&!preview){
    const value={total:total(),known:0};
    const broadCount=value.total>Math.max(10000,Math.floor(context.rows/20))&&!/names_fts|directories_fts|rtrim\(f\.nameKey/.test(countFrom);
    const knownFrom=broadCount?countFrom.replace(' FROM files f',` FROM files f INDEXED BY ${usesSize?'file_size':'file_modified'}`):countFrom;
    const creation=usesCreated?db.query(`SELECT count(CASE WHEN ${known} THEN 1 END) AS known,count(CASE WHEN f.createdMs IS NULL THEN 1 END) AS createdUnchecked,count(CASE WHEN f.createdMs=0 THEN 1 END) AS createdUnknown${countFrom}`).get(...plan.args):undefined;
    value.known=creation?.known??(known==='1'?value.total:db.query(`SELECT count(*) AS n${knownFrom} AND ${known}`).get(...plan.args).n);
    coverage={...value,...creation,matched:filters.length?db.query('SELECT count(*) AS n'+filtered).get(...args).n:value.total,properties:usesSize||usesDate||usesCreated||empty};
    if(durableKey)writeExactCounts(index,durableKey,coverage);
    if(!local){
      if(context.counts.size>=512)context.counts.delete(context.counts.keys().next().value!);
      context.counts.set(countKey,coverage!);
    }
  }
  const matched=coverage?.matched??context.rows;
  // sort:type has no index: it orders the matched set by the lower-cased extension (empty when the name has no dot).
  const typeKey="CASE WHEN instr(f.nameKey,'.')=0 THEN '' ELSE substr(f.nameKey,length(rtrim(f.nameKey,replace(f.nameKey,'.','')))+1) END";
  const orders:Record<string,string>={name:'f.nameKey,f.id',type:typeKey+',f.nameKey,f.id','type-desc':typeKey+' DESC,f.nameKey DESC,f.id DESC','name-desc':'f.nameKey DESC,f.id DESC',path:'d.pathKey,d.id,f.nameKey,f.id','path-desc':'d.pathKey DESC,d.id DESC,f.nameKey DESC,f.id DESC',new:'f.mtime DESC,f.id DESC',old:'f.mtime ASC NULLS LAST,f.id',big:'f.size DESC,f.id DESC',small:'f.size ASC NULLS LAST,f.id'};
  const reverseOrders:Record<string,string>={type:orders['type-desc'],'type-desc':orders.type,name:orders['name-desc'],'name-desc':orders.name,path:orders['path-desc'],'path-desc':orders.path,new:'f.mtime ASC,f.id',old:'f.mtime DESC NULLS FIRST,f.id DESC',big:'f.size ASC,f.id',small:'f.size DESC NULLS FIRST,f.id DESC'};
  const ranked=(!pq.sort&&pq.smart)||pq.sort==='relevance';
  const selections=ranked?(pq.learned||[]).flatMap(s=>{const p=splitPath(s.path),row=db.query('SELECT id FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?').get(p.parent,p.name);return row?[{id:row.id,boost:s.boost}]:[];}):[];
  const ranking=ranked?relevanceOrder(pq,selections):undefined;
  const reverse=!ranked&&offset>matched/2,sort=pq.sort||'name',order=ranking?ranking.sql+',f.nameKey,f.id':reverse?(reverseOrders[sort]||reverseOrders.name):(orders[sort]||orders.name);
  const pageLimit=Math.min(limit,Math.max(0,matched-offset)),pageOffset=reverse?Math.max(0,matched-offset-pageLimit):offset;
  const indexes:Record<string,string>={name:'file_names','name-desc':'file_names',big:'file_size',small:'file_size',new:'file_modified',old:'file_modified'};
  const pathOrder=pq.sort==='path'||pq.sort==='path-desc';
  let pageFrom=filtered;
  const broad=preview?!/names_fts|directories_fts|rtrim\(f\.nameKey/.test(plan.sql)&&!pq.sizeFilter&&!pq.dmFilter&&!pq.dcFilter:matched>Math.max(10000,context.rows/20)&&!(/rtrim\(f\.nameKey/.test(plan.sql)&&matched<500000);
  if(pathOrder&&getMeta(db,'ordered')==='1'&&broad)pageFrom=filtered.replace(' FROM files f JOIN directories d ON d.id=f.parent',' FROM directories d INDEXED BY directory_names CROSS JOIN files f INDEXED BY parent_names ON f.parent=d.id');
  else if(broad){const indexName=indexes[pq.sort||'name'];if(indexName)pageFrom=filtered.replace(' FROM files f JOIN directories d ON d.id=f.parent',` FROM files f INDEXED BY ${indexName} CROSS JOIN directories d ON d.id=f.parent`);}
  let rows:any[];
  // Type has no covering order; don't sort the whole lookup before showing the first rows.
  const boundedType=preview&&!range&&context.rows>32768&&(sort==='type'||sort==='type-desc');
  if(boundedType){
    const low=db.query('SELECT min(id) AS id FROM files').get().id;
    const page=filtered.replace(' FROM files f JOIN directories d ON d.id=f.parent',' FROM files f NOT INDEXED CROSS JOIN directories d ON d.id=f.parent');
    rows=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir${page} AND f.id>=? AND f.id<? ORDER BY ${order} LIMIT ?`).all(...args,low,low+32768,limit);
    return {paths:rows.map(r=>r.path),properties:rows,offset,nextOffset:null,
      [preparedFileStamp]:JSON.stringify([s.mtimeMs,s.size,context.inode]),
      snapshotId:`${source}:${liveRevision}:${propertiesRevision}:${timeBucket}:preview`,snapshot:true,complete:false,provisional:true,
      coverage:{indexed:context.rows,matched:null,metadataUnknown:null},engine:'sqlite-trigram',
      warnings:['Preview from a bounded part of the lookup; global order and count are pending.','Configured exclusions and file permissions apply.']};
  }
  // A single lowercase name prefix necessarily matches the full-path literal.
  // Its lexical tiers (exact/stem and prefix) outrank every non-prefix match,
  // even with the bounded learned boost. Rank only that indexed name range.
  const group=termGroups(pq),prefix=ranking&&!pq.contentCandidates?.length&&!pq.wholeWord&&pq.matchCase!==true&&group.length===1&&group[0].length===1&&/^[a-z0-9_-]+$/.test(group[0][0])&&!pq.constraints.length&&pq.favorites===undefined&&!pq.sizeFilter&&!pq.dmFilter&&!pq.dcFilter&&!pq.omit?.length&&selections.every(s=>s.boost>=0&&s.boost<=48)?group[0][0]:undefined;
  let prefixRows:any[]|undefined;
  if(prefix){
    const upper=prefix.slice(0,-1)+String.fromCharCode(prefix.charCodeAt(prefix.length-1)+1);
    const needed=pageOffset+pageLimit;
    const legacy=getMeta(db,'version')==='2';
    let ids:{id:number}[];
    if(!legacy&&selections.length===0&&needed>0&&needed<=2000&&db.query('SELECT count(*) AS n FROM (SELECT 1 FROM files f INDEXED BY file_names WHERE f.nameKey>=? AND f.nameKey<? LIMIT 4097)').get(prefix,upper).n>4096){
      const head=db.query(`SELECT f.id,(${ranking!.sql}) AS _score,f.nameKey FROM files f INDEXED BY file_names WHERE f.nameKey=? OR (f.nameKey>=? AND f.nameKey<? AND instr(substr(f.nameKey,?),'.')=0) ORDER BY _score,f.nameKey,f.id`).all(...ranking!.args,prefix,prefix+'.',prefix+'/',prefix.length+2) as {id:number}[];
      const collected=head.map(r=>r.id),seen=new Set(collected);
      if(preferApplications(pq)&&collected.length<needed){
        if(!context.apps)context.apps=db.query("SELECT f.id,f.nameKey FROM files f WHERE f.id IN (SELECT rowid FROM names_fts WHERE names_fts MATCH ?) AND substr(f.nameKey,-4)='.app' ORDER BY f.nameKey,f.id").all('".app"') as {id:number;nameKey:string}[];
        for(const r of context.apps){
          if(r.nameKey<prefix)continue;
          if(r.nameKey>=upper)break;
          if(!seen.has(r.id)){seen.add(r.id);collected.push(r.id);if(collected.length>=needed)break;}
        }
      }
      const contentSql=contentBucketSql(pq);
      for(const b of (preferApplications(pq)?[0,4,5,8,10]:[0,2,4,5,8,10])){
        if(collected.length>=needed)break;
        const part=db.query(`SELECT f.id FROM files f INDEXED BY file_names WHERE f.nameKey>=? AND f.nameKey<? AND (${contentSql})=? ORDER BY f.nameKey,f.id LIMIT ?`).all(prefix,upper,b,needed-collected.length+head.length) as {id:number}[];
        for(const r of part)if(!seen.has(r.id)){seen.add(r.id);collected.push(r.id);if(collected.length>=needed)break;}
      }
      ids=collected.slice(pageOffset,needed).map(id=>({id}));
    } else {
      ids=db.query(`SELECT f.id FROM files f INDEXED BY file_names WHERE f.nameKey>=? AND f.nameKey<? ORDER BY ${order} LIMIT ? OFFSET ?`).all(prefix,upper,...ranking!.args,pageLimit,pageOffset);
    }
    if((preview&&ids.length>0)||ids.length===pageLimit){
      const fetch=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir FROM files f JOIN directories d ON d.id=f.parent WHERE f.id=?`);
      prefixRows=ids.map(r=>fetch.get(r.id));
    }
  }
  if(prefixRows)rows=prefixRows;
  else if(ranking&&!pq.fuzzy.length&&!pq.constraints.length&&!pq.favorites&&!pq.sizeFilter&&!pq.dmFilter&&!pq.dcFilter){
    // Empty smart views can stop on the covering name index as soon as a
    // human-content bucket fills the page. No whole-index relevance sort.
    rows=[];let skip=pageOffset;
    if(!needsDirectories){
      const filesRanked=filtered.replace(' FROM files f JOIN directories d ON d.id=f.parent',' FROM files f INDEXED BY file_names')+` AND ${ranking.sql}=?`;
      const ids:number[]=[];
      for(const score of [0,10,20,25,40,50]){
        const parameters=[...args,...ranking.args,score];
        if(skip){
          const key='rank:'+countKey+':'+score;let count=context.counts.get(key)?.matched;
          if(count===undefined){
            count=db.query('SELECT count(*) AS n FROM (SELECT 1'+filesRanked+' LIMIT ?)').get(...parameters,skip+1).n;
            if(count<=skip){if(context.counts.size>=512)context.counts.delete(context.counts.keys().next().value!);context.counts.set(key,{total:count,known:count,matched:count});}
          }
          if(skip>=count){skip-=count;continue;}
        }
        ids.push(...(db.query(`SELECT f.id${filesRanked} ORDER BY f.nameKey,f.id LIMIT ? OFFSET ?`).all(...parameters,pageLimit-ids.length,skip) as {id:number}[]).map(r=>r.id));
        skip=0;if(ids.length>=pageLimit)break;
      }
      const fetch=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir FROM files f JOIN directories d ON d.id=f.parent WHERE f.id=?`);
      rows=ids.map(id=>fetch.get(id));
    } else {
      const rankedFrom=filtered.replace(' FROM files f JOIN directories d ON d.id=f.parent',' FROM files f INDEXED BY file_names CROSS JOIN directories d ON d.id=f.parent')+` AND ${ranking.sql}=?`;
      for(const score of [0,10,20,25,40,50]){
        const parameters=[...args,...ranking.args,score];
        if(skip){
          const key='rank:'+countKey+':'+score;let count=context.counts.get(key)?.matched;
          if(count===undefined){
            count=db.query('SELECT count(*) AS n FROM (SELECT 1'+rankedFrom+' LIMIT ?)').get(...parameters,skip+1).n;
            if(count<=skip){if(context.counts.size>=512)context.counts.delete(context.counts.keys().next().value!);context.counts.set(key,{total:count,known:count,matched:count});}
          }
          if(skip>=count){skip-=count;continue;}
        }
        rows.push(...db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir${rankedFrom} ORDER BY f.nameKey,f.id LIMIT ? OFFSET ?`).all(...parameters,pageLimit-rows.length,skip));
        skip=0;if(rows.length>=pageLimit)break;
      }
    }
  }
  else if(ranking&&!needsDirectories){
    const filesOnly=filtered.replace(/ CROSS JOIN directories d ON d\.id=f\.parent| JOIN directories d ON d\.id=f\.parent/,'');
    const page=`SELECT f.id,(${ranking.sql}) AS _rank${filesOnly} ORDER BY _rank,f.nameKey,f.id LIMIT ? OFFSET ?`;
    rows=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir FROM (${page}) page JOIN files f ON f.id=page.id JOIN directories d ON d.id=f.parent ORDER BY page._rank,f.nameKey,f.id`).all(...ranking.args,...args,pageLimit,pageOffset);
  }
  else if(ranking){rows=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir${filtered} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args,...ranking.args,pageLimit,pageOffset);}
  else if(!needsDirectories&&!pathOrder) {
    const filesOnly=pageFrom.replace(/ CROSS JOIN directories d ON d.id=f.parent| JOIN directories d ON d.id=f.parent/,'');
    const page=`SELECT f.id${filesOnly} ORDER BY ${order} LIMIT ? OFFSET ?`;
    rows=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir FROM (${page}) page JOIN files f ON f.id=page.id JOIN directories d ON d.id=f.parent ORDER BY ${order}`).all(...args,pageLimit,pageOffset);
  } else rows=db.query(`SELECT ${FULL} AS path,f.size,f.mtime,f.dir${pageFrom} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args,pageLimit,pageOffset);
  if(reverse)rows.reverse();
  if(preview)return {paths:rows.map(r=>r.path),properties:rows,offset,nextOffset:null,
    [preparedFileStamp]:JSON.stringify([s.mtimeMs,s.size,context.inode]),
    snapshotId:`${source}:${liveRevision}:${propertiesRevision}:${timeBucket}${local?.digest??''}`,snapshot:true,complete:false,provisional:true,
    coverage:{indexed:context.rows,matched:null,metadataUnknown:null},engine:'sqlite-trigram',warnings:['Exact match count is pending.','Configured exclusions and file permissions apply.']};
  const unknown=coverage!.total-coverage!.known;
  return {paths:rows.map(r=>r.path),properties:rows,offset,nextOffset:offset+rows.length<matched?offset+rows.length:null,
    [preparedFileStamp]:JSON.stringify([s.mtimeMs,s.size,context.inode]),
    snapshotId:`${source}:${liveRevision}:${propertiesRevision}:${timeBucket}${local?.digest??''}`,snapshot:true,complete:unknown===0,
    coverage:{indexed:context.rows,matched,metadataUnknown:unknown,...(usesCreated?{createdUnchecked:coverage!.createdUnchecked,createdUnknown:coverage!.createdUnknown}:{})},engine:'sqlite-trigram',
    warnings:[...(usesCreated&&coverage!.createdUnchecked?[`${coverage!.createdUnchecked} paths have not been checked for creation date; run fe properties --created --index ${index}.`]:[]),
      ...(usesCreated&&coverage!.createdUnknown?[`${coverage!.createdUnknown} paths have no available creation date.`]:[]),
      ...(unknown&&!usesCreated?[`${unknown} matching paths have unknown file properties; run fe properties --index ${index}.`]:[]),'Configured exclusions and file permissions apply.']};
}

/** Exact selective filename search while the prepared lookup trails the journal.
 * FTS enumerates every prepared name/parent containing the literal. Fold only
 * pending rows matching the same query, then check each candidate's ancestry.
 * Higher-cardinality searches use the regular ordered, resumable lookup. */
export function canReadPendingLiteral(pq:ParsedQuery,offset:number) {
  if(offset||pq.contentCandidates?.length||pq.sort||pq.smart||pq.wholeWord||pq.matchCase!==undefined||pq.omit?.length||pq.favorites||pq.fuzzy.length||pq.sizeFilter||pq.dmFilter||pq.dcFilter||pq.constraints.length!==1)return false;
  const c=pq.constraints[0];
  return !c.negate&&c.field!=='folder'&&!!c.literal&&[...c.literal].length>=3&&!c.literal.includes('/');
}
export function exactPendingLiteral(index:string,pq:ParsedQuery,limit:number,pending:PendingSearch,preview=false) {
  const prepared=openReady(index,true);if(!prepared)return;
  const live=openLiveReadonly(),literal=pq.constraints[0].literal!.normalize('NFC').toLowerCase(),nameOnly=pq.constraints[0].field==='name'||nameText(pq,pq.constraints[0].literal!);
  const candidates=new Map<string,string>(),quoted='"'+literal.replace(/"/g,'""')+'"';
  // Keeping all matches below a fixed ceiling permits the ordinary SQLite
  // ordering for broad/paginated results and bounds memory for this fast path.
  const maxCandidates=512;
  const add=(p:string)=>{
    const clean=p.replace(/\/$/,'')||'/';
    const target=nameOnly?path.basename(clean):clean;
    if(target.normalize('NFC').toLowerCase().includes(literal)&&(!candidates.has(clean)||p.endsWith('/')))candidates.set(clean,p);
    return candidates.size<=maxCandidates;
  };
  try{
    prepared.exec('BEGIN');live.exec('PRAGMA busy_timeout=1000; BEGIN');
    const source=getMeta(prepared,'source'),applied=Number(getMeta(prepared,'liveRevision'));
    const state=live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(index,source);
    if(source!==pending.source||!state||baseStamp(index)!==source)return;
    const tables=journalTables(live).filter(t=>t!=='tree_barriers');
    if(preview){
      // Count index entries before filtering by membership or term. A no-match
      // preview remains bounded even with millions of unrelated tombstones.
      let budget=16384;
      for(const t of tables){
        const n=live.query('SELECT count(*) AS n FROM (SELECT 1 FROM '+t+' INDEXED BY '+t+'_revision WHERE scope=? AND revision>? LIMIT ?)').get(index,applied,budget+1).n;
        if(n>budget)return;
        budget-=n;
      }
    }
    const nameRows=prepared.query('SELECT '+FULL+' AS path FROM names_fts JOIN files f ON f.id=names_fts.rowid JOIN directories d ON d.id=f.parent WHERE names_fts MATCH ? LIMIT ?').all(quoted,maxCandidates+1);
    if(nameRows.length>maxCandidates)return;
    for(const row of nameRows)if(!add(row.path))return;
    if(!nameOnly){
      const parentRows=prepared.query('SELECT '+FULL+' AS path FROM directories_fts CROSS JOIN directories d ON d.id=directories_fts.rowid CROSS JOIN files f ON f.parent=d.id WHERE directories_fts MATCH ? LIMIT ?').all(quoted,maxCandidates+1);
      if(parentRows.length>maxCandidates)return;
      for(const row of parentRows)if(!add(row.path))return;
    }
    // Search pending rows only. An ASCII anchor avoids invoking JS for every row
    // while remaining conservative for NFC/case folding of Unicode names.
    const anchor=literal.match(/[._0-9 -]+/g)?.sort((a,b)=>b.length-a.length)[0];
    const textAnchor=anchor||literal.match(/[a-z]{3,}/)?.[0];
    // Non-ASCII paths can normalize to ASCII (e.g. Kelvin sign); include those
    // candidates for the JS normalization check when using a letter anchor.
    const asciiFast=anchor?' AND instr(path,?)>0':textAnchor?" AND (instr(lower(path),?)>0 OR length(path)<>length(CAST(path AS BLOB)))":'';
    for(const t of tables){
      const rows=live.query('SELECT path FROM '+t+' WHERE scope=? AND revision>? AND present=1'+asciiFast).iterate(index,applied,...(textAnchor?[textAnchor]:[]));
      for(const row of rows)if(!add(row.path))return;
    }
    const exact=live.query(tables.map(t=>'SELECT present,revision FROM '+t+' WHERE scope=? AND path=?').join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const layers=journalTables(live);
    const barrier=live.query(layers.map(t=>'SELECT revision FROM '+t+' WHERE scope=? AND path=?'+(t==='tree_barriers'?'':' AND tree=1')).join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const cutoffs=new Map<string,number>();
    const cutoff=(p:string):number=>{
      if(cutoffs.has(p))return cutoffs.get(p)!;
      const own=barrier.get(...layers.flatMap(()=>[index,p]))?.revision??-1;
      const value=p===path.dirname(p)?own:Math.max(own,cutoff(path.dirname(p)));
      cutoffs.set(p,value);return value;
    };
    const visible=new Map<string,string>();
    for(const [clean,display] of candidates){
      const own=exact.get(...tables.flatMap(()=>[index,clean]));
      if(own?.present===0||cutoff(path.dirname(clean))>(own?.revision??applied))continue;
      visible.set(clean,display);
    }
    // The prepared order breaks identical basenames with file IDs. A partial
    // lookup has no final ID for new paths; delegate ties and later pages.
    if(visible.size>limit)return;
    const names=new Set<string>();
    const rows=[...visible.entries()].map(([p,display])=>({p,display,key:path.basename(p).normalize('NFC').toLowerCase()}));
    for(const row of rows){if(names.has(row.key))return;names.add(row.key);}
    rows.sort((a,b)=>Buffer.compare(Buffer.from(a.key),Buffer.from(b.key)));
    const properties=rows.map(({p,display})=>{
      const s=splitPath(p);
      const old=prepared.query('SELECT size,mtime,dir FROM files WHERE parent=(SELECT id FROM directories WHERE path=?) AND name=?').get(s.parent,s.name);
      if((exact.get(...tables.flatMap(()=>[index,p]))?.revision??-1)>applied){
        try{const stat=fs.statSync(p);return {path:stat.isDirectory()?display:p,size:stat.size,mtime:stat.mtimeMs,dir:Number(stat.isDirectory())};}
        catch(e){if(!['ENOENT','ENOTDIR','EPERM','EACCES','ELOOP','ENAMETOOLONG'].includes(e.code))throw e;}
      }
      return {path:display,size:old?.size??null,mtime:old?.mtime??null,dir:old?.dir??null};
    });
    const paths=properties.map(r=>r.path);
    return {paths,properties,offset:0,nextOffset:null,snapshotId:source+':'+state.revision+':overlay:'+getMeta(prepared,'propertiesRevision'),
      snapshot:true,engine:'sqlite-journal',complete:true,coverage:{matched:paths.length,metadataUnknown:0},
      warnings:['Configured exclusions and file permissions apply.']};
  }finally{if(prepared.inTransaction)prepared.exec('ROLLBACK');live.close();}
}

/** An interactive backlog page uses the newest bounded journal entries and an
 * indexed basename lookup. Every candidate is checked against the exact latest
 * path and ancestor barriers in the same read transaction. */
export function pendingFilenamePage(index:string,pq:ParsedQuery,limit:number,offset:number,pending:PendingSearch) {
  if(offset||pq.sizeFilter||pq.dmFilter||pq.dcFilter||['new','old','big','small'].includes(pq.sort||''))return;
  const terms=[...pq.fuzzy.flatMap(t=>t.replace(/^'/,'').split('|')),...pq.constraints.filter(c=>!c.negate&&c.field!=='folder').map(c=>c.literal||'')].filter(t=>t.length>=2);
  if(!terms.length)return;
  const prepared=openReady(index);if(!prepared)return;
  const live=openLiveReadonly();
  try{
    live.exec('PRAGMA busy_timeout=1000;BEGIN');
    const state=live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(index,pending.source);
    if(!state||baseStamp(index)!==pending.source)return;
    const tables=journalTables(live).filter(t=>t!=='tree_barriers');
    const candidates=new Map<string,string>(),matches=queryMatcher(pq);
    const addCandidate=(p:string)=>{
      const key=p.replace(/\/$/,'')||'/';
      if(matches(p)&&(!candidates.has(key)||p.endsWith('/')))candidates.set(key,p);
    };
    for(const t of tables){
      const rows=live.query('SELECT path,present FROM '+t+' WHERE scope=? AND revision>? ORDER BY revision DESC LIMIT 4096').iterate(index,pending.applied);
      for(const row of rows)if(row.present)addCandidate(row.path);
    }
    // Exact basename seeds also keep stable files visible amid unrelated repairs.
    for(const term of terms.slice(0,8)){
      const name=path.basename(term).normalize('NFC').toLowerCase();
      if(path.isAbsolute(term)&&matches(term)&&tables.some(t=>live.query('SELECT 1 FROM '+t+' WHERE scope=? AND path=? AND present=1').get(index,term)))addCandidate(term);
      const rows=prepared.query("SELECT "+FULL+" AS path FROM files f INDEXED BY file_names JOIN directories d ON d.id=f.parent WHERE f.nameKey>=? AND f.nameKey<? ORDER BY f.nameKey LIMIT ?").iterate(name,name+String.fromCodePoint(0x10FFFF),limit+1);
      for(const row of rows)addCandidate(row.path);
    }
    const exact=live.query(tables.map(t=>'SELECT present,revision FROM '+t+' WHERE scope=? AND path=?').join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const barriers=live.query([...tables.map(t=>'SELECT revision FROM '+t+' WHERE scope=? AND path=? AND tree=1'),...(tables.length===2?['SELECT revision FROM tree_barriers WHERE scope=? AND path=?']:[])].join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const ancestors=new Map<string,number>();
    const cutoff=(p:string):number=>{
      let value=ancestors.get(p);
      if(value===undefined){
        value=barriers.get(...Array.from({length:tables.length===2?3:1},()=>[index,p]).flat())?.revision??-1;
        if(p!==path.dirname(p))value=Math.max(value,cutoff(path.dirname(p)));
        ancestors.set(p,value);
      }
      return value;
    };
    const heap=new PageHeap(limit,pq.sort,(!pq.sort&&pq.smart)||pq.sort==='relevance'?pq:undefined);
    for(const [clean,p] of candidates){
      const own=exact.get(...tables.flatMap(()=>[index,clean]));
      if(own?.present===0||cutoff(path.dirname(clean))>(own?.revision??pending.applied))continue;
      let display=p;
      if(p.endsWith('/')&&own?.revision>pending.applied){
        try{if(!fs.statSync(clean).isDirectory())display=clean;}
        catch(e){if(!['ENOENT','ENOTDIR','EPERM','EACCES','ELOOP','ENAMETOOLONG'].includes(e.code))throw e;}
      }
      heap.add(display);
    }
    return {paths:heap.page(0),offset:0,nextOffset:null,snapshotId:pending.source+':'+pending.applied+':pending:'+state.revision,
      snapshot:true,engine:'sqlite-trigram',provisional:true,complete:false,coverage:{matched:null,metadataUnknown:null},
      warnings:['The filename lookup is catching up. Showing verified recent matches and basename prefixes. Counts and pagination are pending.']};
  }finally{live.close();}
}

/** Journal rows still waiting for the prepared lookup. Scans only the hot `changes` layer
 * (bounded by LIVE_PATH_LIMIT) and verifies every candidate against newer tombstones and
 * subtree barriers, so a huge merged backlog never blocks a query. */
function recentJournalMatches(index:string,pq:ParsedQuery,pending:PendingSearch,basePaths:string[]=[],budgetMs=1500):{fresh:string[];removed:Set<string>} {
  const live=openLiveReadonly(),matches=queryMatcher(pq),started=performance.now();
  const found=new Map<string,string>();
  try{
    live.exec('PRAGMA busy_timeout=1000;BEGIN');
    const state=live.query('SELECT revision FROM scopes WHERE name=? AND stamp=?').get(index,pending.source);
    if(!state||baseStamp(index)!==pending.source)return {fresh:[],removed:new Set()};
    const tables=journalTables(live).filter(t=>t!=='tree_barriers');
    // The live service compacts the hot `changes` layer into `merged_changes`, so recent files can sit in
    // either. Stream each layer newest-first through its revision index; the shared time budget bounds the
    // work however large the backlog is (older pending rows appear once the lookup has caught up).
    let n=0,expired=false;
    for(const t of tables){
      if(expired)break;
      for(const row of live.query('SELECT path FROM '+t+' INDEXED BY '+t+'_revision WHERE scope=? AND revision>? AND present=1 ORDER BY revision DESC').iterate(index,pending.applied)){
        if((++n&2047)===0&&performance.now()-started>budgetMs){expired=true;break;}
        if(matches(row.path)){const key=row.path.replace(/\/$/,'')||'/';if(!found.has(key)||row.path.endsWith('/'))found.set(key,row.path);}
      }
    }
    const exact=live.query(tables.map(t=>'SELECT present,revision FROM '+t+' WHERE scope=? AND path=?').join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const layers=journalTables(live);
    const barrier=live.query(layers.map(t=>'SELECT revision FROM '+t+' WHERE scope=? AND path=?'+(t==='tree_barriers'?'':' AND tree=1')).join(' UNION ALL ')+' ORDER BY revision DESC LIMIT 1');
    const cutoffs=new Map<string,number>();
    const cutoff=(p:string):number=>{
      let value=cutoffs.get(p);
      if(value===undefined){value=barrier.get(...layers.flatMap(()=>[index,p]))?.revision??-1;if(p!==path.dirname(p))value=Math.max(value,cutoff(path.dirname(p)));cutoffs.set(p,value);}
      return value;
    };
    const verified:string[]=[],removed=new Set<string>();
    for(const [clean,display] of found){
      const own=exact.get(...tables.flatMap(()=>[index,clean]));
      if(own?.present===0||cutoff(path.dirname(clean))>(own?.revision??pending.applied))continue;
      verified.push(display);
    }
    // Prepared rows deleted (or whose subtree was replaced) after the lookup's last applied revision.
    for(const p of basePaths){
      const clean=p.replace(/\/$/,'')||'/',own=exact.get(...tables.flatMap(()=>[index,clean]));
      if(own?.present===0||cutoff(path.dirname(clean))>(own?.revision??pending.applied))removed.add(clean);
    }
    return {fresh:verified,removed};
  }finally{live.close();}
}
/** Merge verified recent journal matches into one page of the (older) prepared lookup.
 * First page only; later pages stay on the prepared snapshot and say so. */
export function overlayPending(index:string,pq:ParsedQuery,limit:number,offset:number,base:any,pending:PendingSearch) {
  if(pq.dcFilter)throw new Error('Creation dates are unavailable until the saved lookup catches up with the journal');
  if(!base)return base;
  const behind=Math.max(0,pending.target-pending.applied);
  const note=`Fast lookup is ${behind} journal revisions behind and is catching up in the background. Recent changes are merged from the journal; older pending changes appear after catch-up.`;
  const warnings=[...(base.warnings||[]),note];
  if(offset>0)return {...base,complete:false,warnings};
  let fresh:string[],removed:Set<string>;
  try{({fresh,removed}=recentJournalMatches(index,pq,pending,(base.properties||[]).map((r:any)=>r.path)));}catch(e){return {...base,complete:false,warnings:[...warnings,'Recent journal merge failed: '+String(e.message).slice(0,200)]};}
  const props=new Map<string,any>();
  for(const row of (base.properties||[])){const key=row.path.replace(/\/$/,'')||'/';if(!removed.has(key))props.set(key,row);}
  let added=0;
  const minTime=pq.dmFilter?dmCutoff(pq.dmFilter):undefined;
  for(const p of fresh){
    const key=p.replace(/\/$/,'')||'/';let row:any;
    try{const stat=fs.statSync(key);row={path:stat.isDirectory()&&!p.endsWith('/')?p+'/':p,size:stat.size,mtime:stat.mtimeMs,dir:Number(stat.isDirectory())};}
    catch(e){if(!['ENOENT','ENOTDIR','EPERM','EACCES','ELOOP'].includes(e.code))throw e;continue;}
    if(pq.sizeFilter){
      const f=pq.sizeFilter,v=row.size;
      const ok=f.op==='range'?v>=f.bytes&&v<=(f.maxBytes??Infinity):f.op==='<'?v<f.bytes:f.op==='>'?v>f.bytes:f.op==='<='?v<=f.bytes:f.op==='>='?v>=f.bytes:v===f.bytes;
      if(!ok)continue;
    }
    if(minTime!==undefined&&row.mtime<minTime)continue;
    if(!props.has(key))added++;
    props.set(key,row);
  }
  if(!added&&!fresh.length&&!removed.size)return {...base,complete:false,warnings};
  const rows=[...props.values()];
  const sort=pq.sort,time=(r:any)=>r.mtime??-Infinity;
  let ordered:any[];
  if(sort==='new')ordered=rows.sort((a,b)=>time(b)-time(a)||(a.path<b.path?-1:1));
  else if(sort==='old')ordered=rows.sort((a,b)=>(a.mtime??Infinity)-(b.mtime??Infinity)||(a.path<b.path?-1:1));
  else if(sort==='big')ordered=rows.sort((a,b)=>(b.size??-1)-(a.size??-1)||(a.path<b.path?-1:1));
  else if(sort==='small')ordered=rows.sort((a,b)=>(a.size??Infinity)-(b.size??Infinity)||(a.path<b.path?-1:1));
  else {
    const heap=new PageHeap(limit,sort,(!sort&&pq.smart)||sort==='relevance'?pq:undefined),byPath=new Map(rows.map(r=>[r.path,r]));
    for(const r of rows)heap.add(r.path);
    ordered=heap.page(0).map(p=>byPath.get(p)!);
  }
  const page=ordered.slice(0,limit);
  const matched=base.coverage?.matched;
  return {...base,paths:page.map(r=>r.path),properties:page,complete:false,
    nextOffset:matched!=null&&page.length<matched+added?page.length:base.nextOffset,
    coverage:{...base.coverage,matched:matched!=null?Math.max(0,matched+added-removed.size):matched},
    snapshotId:base.snapshotId+':overlay:'+pending.target,warnings};
}

class PageHeap {
  values:{p:string;key:string;rank:number;priority:number}[]=[];bytes=0;
  constructor(readonly capacity:number,readonly mode='name',readonly query?:ParsedQuery,readonly priority?:((p:string)=>number)){}
  compare(a:{p:string;key:string;rank:number;priority:number},b:{p:string;key:string;rank:number;priority:number}){if(a.priority!==b.priority)return a.priority-b.priority;if(a.rank!==b.rank)return a.rank-b.rank;const c=a.key<b.key?-1:a.key>b.key?1:a.p<b.p?-1:a.p>b.p?1:0;return this.mode.endsWith('-desc')?-c:c;}
  worse(a:{p:string;key:string;rank:number;priority:number},b:{p:string;key:string;rank:number;priority:number}){return this.compare(a,b)>0;}
  add(p:string){const file=p.replace(/\/$/,''),key=this.mode.startsWith('path')?path.dirname(file)+'/\0'+path.basename(file):path.basename(file);const value={p,key:key.toLowerCase(),rank:this.query?relevanceScore(p,this.query,this.query.learned?.find(s=>s.path===p)?.boost||0):0,priority:this.priority?.(p)??0};
    if(this.values.length<this.capacity){this.values.push(value);this.bytes+=Buffer.byteLength(p)*2;let i=this.values.length-1;while(i){const parent=(i-1)>>1;if(!this.worse(this.values[i],this.values[parent]))break;[this.values[i],this.values[parent]]=[this.values[parent],this.values[i]];i=parent;}}
    else if(this.worse(this.values[0],value)){this.bytes+=Buffer.byteLength(p)*2-Buffer.byteLength(this.values[0].p)*2;this.values[0]=value;let i=0;while(2*i+1<this.values.length){let child=2*i+1;if(child+1<this.values.length&&this.worse(this.values[child+1],this.values[child]))child++;if(!this.worse(this.values[child],this.values[i]))break;[this.values[child],this.values[i]]=[this.values[i],this.values[child]];i=child;}}
    if(this.bytes>64*1024*1024)throw new Error('Result page exceeds 64 MiB; use an earlier page or narrower query');
  }
  page(offset:number){return this.values.sort((a,b)=>this.compare(a,b)).slice(offset).map(r=>r.p);}
}
export async function searchStreaming(index:string,pq:ParsedQuery,limit:number,offset:number) {
  if(pq.dcFilter)throw new Error(`dc: requires a prepared filename lookup; run fe prepare --index ${index}, then fe properties --created --index ${index}`);
  const stamp=baseStamp(index),delta=deltaFor(index),matches=matcher(pq),heap=new PageHeap(offset+limit,pq.sort,(!pq.sort&&pq.smart)||pq.sort==='relevance'?pq:undefined),start=performance.now();let count=0;
  const properties=!!pq.sizeFilter||!!pq.dmFilter||['big','small','new','old'].includes(pq.sort||'');
  const take=(p:string)=>{if(!matches(p))return;count++;if(!pq.sizeFilter&&!pq.dmFilter)heap.add(p);};
  const input=fs.createReadStream(indexPathFor(index),{highWaterMark:256*1024}),lines=createInterface({input,crlfDelay:Infinity});
  try {let n=0;for await(const p of lines){if(++n%4096===0&&performance.now()-start>10000)throw new Error(`Complete search exceeded 10 seconds; run fe prepare --index ${index}`);if(p&&delta.visible(p,true))take(p);}for(const p of delta.additions)take(p);}
  finally{lines.close();input.destroy();}
  if(baseStamp(index)!==stamp||liveRevisionFor(index)!==delta.revision)throw new Error('Index changed during search; restart pagination');
  const paths=heap.page(offset),matched=pq.sizeFilter||pq.dmFilter?0:count;
  return {paths,offset,nextOffset:offset+paths.length<matched?offset+paths.length:null,snapshotId:`${stamp}:${delta.revision}:stream`,snapshot:true,complete:!properties,
    coverage:{matched,metadataUnknown:properties?count:0},engine:'complete-stream',warnings:[`Prepare fast indexed lookup with fe prepare --index ${index}; this search reads the existing path snapshot only.`,...(properties?[`File properties are not indexed; run fe properties --index ${index}.`]:[]),'Configured exclusions and file permissions apply.']};
}
