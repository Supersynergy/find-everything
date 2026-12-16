import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {execFile} from 'node:child_process';
import {Database} from 'bun:sqlite';
import {acquireLock,validateName} from './catalog';
import {ocrDocument,officeText} from './linux-extract';
import {INDEX_DIR,indexPathFor,scopePaths,findBin,track,matchesSize,compareSearchProperties,type EngineOpts,type ParsedQuery} from './engine';
import {deltaFor,liveRevisionFor,livePath,openLiveReadonly,journalChanges} from './delta';
import {bodyTermGroups,wordMatch} from './query-match';
import {omitted} from './file-filters';
import {relevanceScore} from './search-ranking';

// Contents are a separate, explicitly prepared local cache, never a search-time scan.
const TEXT_LIMIT=2*1024*1024;
const DOCUMENT_LIMIT=32*1024*1024;
const PDF_PAGE_LIMIT=1000;
const MATCH_LIMIT=100000;
const TEXT_EXTENSIONS=new Set('txt md mdx markdown rst org csv tsv json jsonl ndjson yaml yml toml ini xml html htm tex log ts tsx js jsx mjs cjs py rs go swift sh bash zsh fish rb java c h cpp cc hpp css scss sql vue svelte'.split(' '));
const OFFICE_EXTENSIONS=new Set(['rtf','doc','docx','odt','wordml']);
const IMAGE_EXTENSIONS=new Set(['png','jpg','jpeg','tif','tiff','heic','bmp','webp']);
/** `documents` keeps broad scopes (home, Documents) to PDFs and Office files; `all` also reads text and source files. */
export type ContentKinds='all'|'documents';
/** refresh: only re-check documents already cached plus new live additions (used after catch-up); a changed base snapshot still traverses. */
export type ContentOptions={ocr?:boolean;maxPages?:number;kinds?:ContentKinds;concurrency?:number;refresh?:boolean};
const HIDDEN=/(?:^|\/)\.[^/]/;
// Formats that never change outcome for the same bytes; other failures are retried by an explicit run.
const FINAL_STATUSES=new Set(['ok','too-large','binary','unsupported-encoding','too-many-pages','no-extractable-text','unsupported']);
/** Decided from the path alone, so unreadable formats cost neither a stat nor a cache row. */
function wanted(file:string,kinds:ContentKinds,ocr:boolean) {
  if(HIDDEN.test(file))return false;
  const ext=path.extname(file).slice(1).toLowerCase();
  return ext==='pdf'||OFFICE_EXTENSIONS.has(ext)||ocr&&IMAGE_EXTENSIONS.has(ext)||kinds==='all'&&TEXT_EXTENSIONS.has(ext);
}
const defaultConcurrency=()=>Math.max(1,Math.min(4,(os.availableParallelism?.()??os.cpus().length)-1));
type ExtractionEvidence={method:string;pages:{page:number;method:string;confidence?:number}[];version:number};
const REMEDY='Run fe content index --index NAME explicitly; search never reads source document bodies or scans folders.';
type ContentQuery=ParsedQuery & {content?:string};
type FileRow={path:string;size:number;mtime:number;ctime:number;ino:number;device:number;status:string;seen:string};
type MatchRow=FileRow & {text:string;rank:number};
export type CachedContentRecord=FileRow & {text:string};
export const contentPath=(index:string)=>path.join(INDEX_DIR,`content-${validateName(index)}.sqlite`);

function openCache(index:string,readonly=false):Database {
  const file=contentPath(index);
  if(!readonly) {
    fs.mkdirSync(INDEX_DIR,{recursive:true,mode:0o700});
    try {const fd=fs.openSync(file,'wx',0o600);fs.closeSync(fd);} catch(error) {if(!(error instanceof Error)||!('code' in error)||error.code!=='EEXIST')throw error;}
  }
  const info=fs.lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||(process.getuid&&info.uid!==process.getuid())||(info.mode&0o077))throw new Error('Unsafe document-content cache: expected an owned private regular file');
  const db=new Database(file,{readonly,create:!readonly});
  db.exec('PRAGMA busy_timeout=1000; PRAGMA cache_size=-4096;');
  // 1.5 GiB: room for the word index plus the trigram index, still a hard bound on local disk use.
  if(!readonly){
    db.exec(`PRAGMA secure_delete=ON; PRAGMA max_page_count=393216;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,size INTEGER,mtime REAL,ctime REAL,ino INTEGER,device INTEGER,status TEXT,seen TEXT);
    CREATE INDEX IF NOT EXISTS content_seen ON files(seen,status);
    CREATE TABLE IF NOT EXISTS extraction(path TEXT PRIMARY KEY,details TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS bodies USING fts5(path UNINDEXED,body,tokenize='unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS doc_ids(path TEXT PRIMARY KEY,id INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS doc_ids_id ON doc_ids(id);`);
    // Substring index ("rechnung" finds "Rechnungsnummer"). Optional: an SQLite without contentless_delete keeps word search.
    try{db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(body,tokenize='trigram',content='',contentless_delete=1)");}catch{/* word search only */}
  }
  return db;
}
const hasGrams=(db:Database)=>!!db.query("SELECT 1 FROM sqlite_master WHERE name='grams'").get();
const gramsReady=(db:Database)=>getMeta(db,'grams')==='1'&&hasGrams(db);
/** Caches from before 0.3.63 have bodies without the id map and substring index: fill both once. */
function migrate(db:Database) {
  if(getMeta(db,'docIds')!=='1')transaction(db,()=>{db.exec('INSERT OR REPLACE INTO doc_ids(path,id) SELECT path,rowid FROM bodies');setMeta(db,'docIds',1);});
  if(getMeta(db,'grams')!=='1'&&hasGrams(db))transaction(db,()=>{db.exec('DELETE FROM grams; INSERT INTO grams(rowid,body) SELECT rowid,body FROM bodies');setMeta(db,'grams',1);});
}
/** Paths are found through doc_ids: deleting by an UNINDEXED FTS column would scan every cached body. */
function removeBody(db:Database,file:string) {
  const row=db.query('SELECT id FROM doc_ids WHERE path=?').get(file) as {id:number}|null;
  if(row){db.query('DELETE FROM bodies WHERE rowid=?').run(row.id);if(hasGrams(db))db.query('DELETE FROM grams WHERE rowid=?').run(row.id);db.query('DELETE FROM doc_ids WHERE path=?').run(file);}
}
function addBody(db:Database,file:string,text:string) {
  db.query('INSERT INTO bodies(path,body) VALUES (?,?)').run(file,text);
  const id=(db.query('SELECT last_insert_rowid() AS id').get() as {id:number}).id;
  db.query('INSERT INTO doc_ids(path,id) VALUES (?,?)').run(file,id);
  if(getMeta(db,'grams')==='1'&&hasGrams(db))db.query('INSERT INTO grams(rowid,body) VALUES (?,?)').run(id,text);
}
/** Same path list, only newer live changes: the cache stays searchable, each hit is still verified against the file. */
const baseOf=(stamp:string)=>stamp.split(':').slice(0,5).join(':');
const sameBase=(a:string,b:string)=>!!a&&!!b&&baseOf(a)===baseOf(b);
function getMeta(db:Database,key:string):string {return (db.query('SELECT value FROM meta WHERE key=?').get(key) as {value:string}|null)?.value??'';}
function setMeta(db:Database,key:string,value:string|number) {db.query('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,String(value));}
function transaction(db:Database,action:()=>void) {
  db.exec('BEGIN IMMEDIATE');
  try {action();setMeta(db,'revision',Number(getMeta(db,'revision')||0)+1);db.exec('COMMIT');}
  catch(error) {db.exec('ROLLBACK');throw error;}
}
function sourceStamp(stat:fs.Stats,revision:number){return [stat.dev,stat.ino,stat.mtimeMs,stat.ctimeMs,stat.size,revision].join(':');}
function sourceState(index:string) {
  const stat=fs.statSync(indexPathFor(index)),delta=deltaFor(index);
  return {stat,delta,stamp:sourceStamp(stat,delta.revision)};
}
/** The same stamp without materializing the live overlay (which can hold a million paths and take seconds). */
function stampOf(index:string){return sourceStamp(fs.statSync(indexPathFor(index)),liveRevisionFor(index));}
const revisionOf=(stamp:string)=>Number(stamp.split(':')[5]??0);
/** Visibility and new paths from journal entries after `after` only: everything cached at that revision was visible then. */
function changesSince(index:string,after:number) {
  const exact=new Map<string,{present:number;revision:number}>(),trees=new Map<string,number>();
  if(fs.existsSync(livePath())){
    const db=openLiveReadonly();
    try{for(const r of journalChanges(db,index,after) as Iterable<{path:string;present:number|null;tree:number;revision:number}>){
      if(r.present!==null)exact.set(r.path,{present:r.present,revision:r.revision});
      if(r.tree)trees.set(r.path.replace(/\/$/,'')||'/',r.revision);
    }}finally{db.close();}
  }
  const visible=(p:string)=>{
    p=p.replace(/\/$/,'')||'/';const own=exact.get(p);let current=p;
    while(current!==path.dirname(current)){current=path.dirname(current);if((trees.get(current)||0)>(own?.revision||0))return false;}
    return own?!!own.present:true;
  };
  return {visible,additions:[...exact].filter(([p,r])=>r.present&&visible(p)).map(([p])=>p)};
}
function sameFile(row:FileRow,stat:fs.Stats) {
  return stat.isFile()&&row.size===stat.size&&row.mtime===stat.mtimeMs&&row.ctime===stat.ctimeMs&&row.ino===stat.ino&&row.device===stat.dev;
}
function errorCode(error:unknown):string {return error instanceof Error&&'code' in error?String(error.code):'';}
/** Image-only, empty, encrypted or over-limit input: the same bytes always give this result, so it is final until the file changes. */
const noText=(error:unknown)=>error instanceof Error&&'exit' in error&&error.exit===2;

async function converted(bytes:Buffer,command:string,args:string[],timeout:number,signal?:AbortSignal,env?:NodeJS.ProcessEnv):Promise<string> {
  return new Promise((resolve,reject)=>{
    const child=track(execFile(command,args,{encoding:'utf8',maxBuffer:TEXT_LIMIT,timeout,killSignal:'SIGKILL',signal,env},(error,stdout)=>{
      // The exit status is kept: the bundled helper exits 2 when the bytes hold no extractable text.
      if(error)reject(Object.assign(new Error(errorCode(error)==='ENOENT'?'Document text extractor is unavailable':'Document extraction failed, timed out, or exceeded 2 MiB'),{exit:error.killed?undefined:error.code}));
      else resolve(stdout);
    }));
    child.stdin?.on('error',(error:NodeJS.ErrnoException)=>{if(error.code!=='EPIPE')reject(error);});
    child.stdin?.end(bytes);
  });
}
async function extract(file:string,deadline:number,signal?:AbortSignal,options:ContentOptions={}):Promise<{status:string;text:string;stat?:fs.Stats;evidence?:ExtractionEvidence}> {
  const ext=path.extname(file).slice(1).toLowerCase();
  const supported=TEXT_EXTENSIONS.has(ext)||ext==='pdf'||OFFICE_EXTENSIONS.has(ext)||options.ocr&&IMAGE_EXTENSIONS.has(ext);
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||!supported||/(?:^|\/)\.[^/]/.test(file))return {status:'unsupported',text:'',stat};
  if(stat.size>(TEXT_EXTENSIONS.has(ext)?TEXT_LIMIT:DOCUMENT_LIMIT))return {status:'too-large',text:'',stat};
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  let bytes:Buffer;
  try {
    const opened=fs.fstatSync(fd);
    if(!sameFile({path:file,size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs,ino:stat.ino,device:stat.dev,status:'',seen:''},opened))return {status:'changed',text:'',stat};
    bytes=Buffer.alloc(stat.size+1);let length=0;
    while(length<bytes.length) {const n=fs.readSync(fd,bytes,length,bytes.length-length,null);if(!n)break;length+=n;}
    if(length!==stat.size)return {status:'changed',text:'',stat};
    bytes=bytes.subarray(0,length);
  } finally {fs.closeSync(fd);}
  signal?.throwIfAborted();
  let text:string,evidence:ExtractionEvidence={method:TEXT_EXTENSIONS.has(ext)?'utf8':ext==='pdf'?'pdf-text':'office-text',pages:[],version:1};
  if(TEXT_EXTENSIONS.has(ext)) {
    try {text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);} catch {return {status:'unsupported-encoding',text:'',stat};}
    if(/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text))return {status:'binary',text:'',stat};
  } else {
    const timeout=Math.max(1,Math.min(options.ocr?30000:5000,Math.floor(deadline-performance.now())));
    if(options.ocr&&(ext==='pdf'||IMAGE_EXTENSIONS.has(ext))){
      const helper=process.env.FE_CONTENT_HELPER??[path.join(path.dirname(fs.realpathSync(process.execPath)),'fe-content-probe'),path.resolve(__dirname,'../app/.build/fe-content-probe')].find(p=>fs.existsSync(p));
      let result;
      try{result=helper?JSON.parse(await converted(bytes,helper,['--ocr-json','--max-pages',String(options.maxPages??32)],timeout,signal))
        :process.platform==='linux'?await ocrDocument(bytes,ext,options.maxPages??32,timeout,signal):null;}
      catch(error){if(helper&&noText(error))return {status:'no-extractable-text',text:'',stat,evidence:{method:'vision-ocr',pages:[],version:1}};throw error;}
      if(!result)return {status:'ocr-unavailable',text:'',stat};
      if(result.version!==1||typeof result.text!=='string'||!Array.isArray(result.pages)||!result.pages.length||result.pages.length>(options.maxPages??32)||result.pages.some((p:any,i:number)=>p.page!==i+1||!['ocr','embedded+ocr'].includes(p.method)))throw new Error('Invalid OCR evidence');
      text=result.text;evidence={method:helper?'vision-ocr':'tesseract-ocr',pages:result.pages,version:1};
    }else if(ext==='pdf') {
      const helper=process.env.FE_CONTENT_HELPER??[path.join(path.dirname(fs.realpathSync(process.execPath)),'fe-content-probe'),path.resolve(__dirname,'../app/.build/fe-content-probe')].find(p=>fs.existsSync(p));
      if(helper){
        try{text=await converted(bytes,helper,[],timeout,signal);}
        catch(error){if(noText(error))return {status:'no-extractable-text',text:'',stat};throw error;}
      }
      else {
        // Probe the same bounded bytes; never silently truncate an oversized PDF.
        const tool=process.env.FE_PDFTOTEXT||findBin('pdftotext');
        const infoTool=process.env.FE_PDFINFO||(path.isAbsolute(tool)?path.join(path.dirname(tool),'pdfinfo'):findBin('pdfinfo'));
        const extractionDeadline=performance.now()+timeout;
        const remaining=()=>{
          const ms=Math.floor(extractionDeadline-performance.now());
          if(ms<=0)throw new Error('PDF extraction timed out');
          return ms;
        };
        const info=await converted(bytes,infoTool,['-enc','UTF-8','-'],remaining(),signal,{...process.env,LC_ALL:'C'});
        const counts=[...info.matchAll(/^Pages:[ \t]*(\d+)[ \t]*\r?$/gm)];
        const pages=counts.length===1?Number(counts[0]?.[1]):NaN;
        if(!Number.isSafeInteger(pages)||pages<1)return {status:'unverified-page-count',text:'',stat};
        if(pages>PDF_PAGE_LIMIT)return {status:'too-many-pages',text:'',stat};
        text=await converted(bytes,tool,['-q','-enc','UTF-8','-nopgbrk','-f','1','-l',String(PDF_PAGE_LIMIT),'-','-'],remaining(),signal);
      }
    }
    else if(process.platform==='darwin')text=await converted(bytes,'/usr/bin/textutil',['-convert','txt','-format',ext,'-stdin','-stdout','-encoding','UTF-8','-noload','-nostore'],timeout,signal);
    else {
      const office=process.platform==='linux'?await officeText(bytes,ext,timeout,signal):null;
      if(office===null)return {status:'extractor-unavailable',text:'',stat};
      text=office;
    }
    if(Buffer.byteLength(text)>TEXT_LIMIT)return {status:'too-large',text:'',stat};
    if(!text.trim())return {status:'no-extractable-text',text:'',stat};
  }
  const current=fs.lstatSync(file);
  if(!sameFile({path:file,size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs,ino:stat.ino,device:stat.dev,status:'',seen:''},current))return {status:'changed',text:'',stat};
  return {status:'ok',text,stat,evidence};
}

export function contentStatus(index:string) {
  if(!fs.existsSync(contentPath(index)))return {exists:false,indexed:0,skipped:0,pending:0,complete:false};
  const db=openCache(index,true);
  try {
    const stamp=getMeta(db,'source');
    const counts=db.query("SELECT count(*) AS total,coalesce(sum(status='ok'),0) AS indexed FROM files WHERE seen=?").get(stamp) as {total:number;indexed:number};
    const current=!!stamp&&stampOf(index)===stamp;
    const traversed=getMeta(db,'complete')==='1';
    return {exists:true,indexed:counts.indexed,skipped:counts.total-counts.indexed,pending:traversed?0:1,complete:current&&traversed&&counts.total===counts.indexed,snapshotCurrent:current};
  } finally {db.close();}
}

/** Bounded export of already extracted text; never opens source document bodies. */
export function readCachedContent(index:string,limit:number) {
  if(!Number.isInteger(limit)||limit<1||limit>10000)throw new Error('Use 1–10000 cached documents');
  if(!fs.existsSync(contentPath(index)))throw new Error('Prepare document text first: fe content index --index NAME');
  const source={stamp:stampOf(index)},db=openCache(index,true);db.exec('BEGIN');
  try {
    if(getMeta(db,'source')!==source.stamp)throw new Error('Document cache is stale; run fe content index first');
    const records=db.query("SELECT f.*,substr(b.body,1,6000) AS text FROM files f JOIN bodies b ON f.path=b.path WHERE f.seen=? AND f.status='ok' ORDER BY f.path LIMIT ?").all(source.stamp,limit+1) as CachedContentRecord[];
    const revision=getMeta(db,'revision'),complete=getMeta(db,'complete')==='1';
    if(stampOf(index)!==source.stamp)throw new Error('Document snapshot changed during export');
    return {records:records.slice(0,limit),limited:records.length>limit,complete,snapshot:`${source.stamp}:content:${revision}`};
  }finally{db.exec('ROLLBACK');db.close();}
}
export function contentSnapshotId(index:string):string|null {
  if(!fs.existsSync(contentPath(index)))return null;
  const source={stamp:stampOf(index)},db=openCache(index,true);
  try {return getMeta(db,'source')===source.stamp?`${source.stamp}:content:${getMeta(db,'revision')}`:null;}
  finally{db.close();}
}
export function matchesCachedContent(row:CachedContentRecord,pq:ParsedQuery):boolean {
  const normalized=row.path.normalize('NFC');
  if(pq.favorites&&!pq.favorites.includes(row.path)||omitted(row.path,pq.omit))return false;
  if(!pq.constraints.every(c=>new RegExp(c.pattern,'i').test(normalized)!==c.negate)||!pq.fuzzy.every(t=>fuzzyMatches(normalized.toLowerCase(),t)))return false;
  if(!matchesSize(row.size,pq.sizeFilter)||pq.dmFilter&&Date.now()-row.mtime>=pq.dmFilter.days*86400000)return false;
  try {return sameFile(row,fs.lstatSync(row.path));}catch{return false;}
}

export async function indexContents(index:string,maxFiles=500,seconds=60,signal?:AbortSignal,options:ContentOptions={}) {
  if(!Number.isInteger(maxFiles)||maxFiles<1||maxFiles>10000||!Number.isFinite(seconds)||seconds<=0||seconds>300)throw new Error('Content indexing requires 1–10000 files and at most 300 seconds');
  if(options.maxPages!==undefined&&(!Number.isInteger(options.maxPages)||options.maxPages<1||options.maxPages>100))throw new Error('OCR requires 1–100 pages per document');
  if(options.kinds!==undefined&&!['all','documents'].includes(options.kinds))throw new Error('Content kinds are all or documents');
  signal?.throwIfAborted();
  const cheap=stampOf(index); // An existing path snapshot is mandatory. No implicit index or walk.
  fs.mkdirSync(INDEX_DIR,{recursive:true,mode:0o700});
  const release=acquireLock(contentPath(index)+'.lock');
  let db:Database|undefined;
  try {
    db=openCache(index);const store=db;
    migrate(store);
    // Settings are remembered, so automatic refreshes keep what the person chose last.
    const kinds:ContentKinds=options.kinds??(getMeta(store,'kinds') as ContentKinds||'all');
    const ocr=options.ocr??getMeta(store,'ocr')==='1';
    const maxPages=options.maxPages??(Number(getMeta(store,'pages'))||undefined);
    const extractOptions:ContentOptions={ocr,maxPages};
    const settings=`${kinds}:${ocr?1:0}`;
    if(getMeta(store,'settings')!==settings)transaction(store,()=>{
      // A narrower or wider selection needs one full pass; rows nobody revisits are removed when it completes.
      if(getMeta(store,'settings'))store.exec("UPDATE files SET seen=''");
      setMeta(store,'settings',settings);setMeta(store,'kinds',kinds);setMeta(store,'ocr',ocr?1:0);if(maxPages)setMeta(store,'pages',maxPages);
      setMeta(store,'cursor',0);setMeta(store,'addition',0);setMeta(store,'complete',0);
    });
    const limit=Math.max(1,Math.min(8,options.concurrency??defaultConcurrency()));
    const deadline=performance.now()+seconds*1000;
    const stored=getMeta(store,'source');
    let processed=0,reused=0,skipped=0,stopped=false;
    const write=(file:string,result:{status:string;text:string;stat?:fs.Stats;evidence?:ExtractionEvidence},stamp:string)=>{
      const stat=result.stat;
      removeBody(store,file);
      store.query('DELETE FROM extraction WHERE path=?').run(file);
      store.query('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?)').run(file,stat?.size??0,stat?.mtimeMs??0,stat?.ctimeMs??0,stat?.ino??0,stat?.dev??0,result.status,stamp);
      if(result.status==='ok')addBody(store,file,result.text);
      if(result.evidence)store.query('INSERT INTO extraction VALUES (?,?)').run(file,JSON.stringify(result.evidence));
    };
    // Extraction runs in parallel; results are written together so a saved position never skips an unfinished file.
    let batch:string[]=[];
    const flush=async(stamp:string,after:()=>void)=>{
      const files=batch;batch=[];
      const results=await Promise.all(files.map(file=>extract(file,deadline,signal,extractOptions).catch(error=>{
        signal?.throwIfAborted();return {status:errorCode(error)==='ENOENT'?'missing':'unreadable-or-extractor-failed',text:''};
      })));
      transaction(store,()=>{files.forEach((file,i)=>{if(results[i].status!=='ok')skipped++;write(file,results[i],stamp);});after();});
    };
    const state=getMeta(store,'complete');
    const full=!(options.refresh&&(state==='1'||state==='refresh')&&sameBase(stored,cheap));
    if(!full) {
      // Refresh: re-check only what is cached (a few thousand documents) and journal changes since the last pass, not the whole path list.
      const source={stamp:cheap,delta:changesSince(index,revisionOf(stored))};
      const rows=store.query('SELECT * FROM files').all() as FileRow[];
      const known=new Set(rows.map(r=>r.path));
      const gone:string[]=[];
      // A committed batch may outlive this process. Resume by checking the remaining files, not by walking the base again.
      const saveBatch=()=>flush(stored,()=>setMeta(store,'complete','refresh'));
      const enqueue=async(file:string)=>{processed++;batch.push(file);if(batch.length>=limit)await saveBatch();};
      for(const row of rows) {
        if(processed>=maxFiles||performance.now()>=deadline){stopped=true;break;}
        signal?.throwIfAborted();
        if(!source.delta.visible(row.path)){gone.push(row.path);processed++;continue;}
        let stat:fs.Stats;
        try{stat=fs.lstatSync(row.path);}catch(error){if(['ENOENT','ENOTDIR'].includes(errorCode(error))){gone.push(row.path);processed++;continue;}throw error;}
        if(sameFile(row,stat)&&FINAL_STATUSES.has(row.status)){reused++;continue;}
        if(sameFile(row,stat))continue; // an earlier failure; an explicit run retries it
        await enqueue(row.path);
      }
      if(!stopped)for(const file of source.delta.additions) {
        if(processed>=maxFiles||performance.now()>=deadline){stopped=true;break;}
        if(known.has(file)||!path.isAbsolute(file)||/[\r\n\0]/.test(file)||!wanted(file,kinds,ocr))continue;
        await enqueue(file);
      }
      if(batch.length)await saveBatch();
      const done=!stopped&&stampOf(index)===source.stamp;
      // A write transaction advances the public snapshot revision, invalidating dependent indexes.
      const advance=done&&stored!==source.stamp;
      const next=done?'1':'refresh';
      if(gone.length||advance||(processed?'refresh':state)!==next)transaction(store,()=>{
        for(const file of gone){removeBody(store,file);store.query('DELETE FROM extraction WHERE path=?').run(file);store.query('DELETE FROM files WHERE path=?').run(file);}
        if(advance){store.query('UPDATE files SET seen=?').run(source.stamp);setMeta(store,'source',source.stamp);}
        setMeta(store,'complete',next);
      });
      const status=contentStatus(index);
      return {...status,processed,reused,skipped:status.skipped,pending:done?0:1,remainingUnknown:!done,refreshed:true};
    }
    const source=sourceState(index);
    if(stored!==source.stamp)transaction(store,()=>{setMeta(store,'source',source.stamp);setMeta(store,'cursor',0);setMeta(store,'addition',0);setMeta(store,'complete',0);});
    else if(state==='1'||state==='refresh')transaction(store,()=>{setMeta(store,'cursor',0);setMeta(store,'addition',0);setMeta(store,'complete',0);});
    let cursor=Number(getMeta(store,'cursor')||0),addition=Number(getMeta(store,'addition')||0);
    const checkpoint=()=>{setMeta(store,'cursor',cursor);setMeta(store,'addition',addition);};
    const touched:string[]=[];
    const visit=async(file:string)=>{
      if(!file||file.endsWith('/')||!path.isAbsolute(file)||file.length>4096||/[\r\n\0]/.test(file)||!wanted(file,kinds,ocr)||!source.delta.visible(file))return;
      signal?.throwIfAborted();
      const cached=store.query('SELECT * FROM files WHERE path=?').get(file) as FileRow|null;
      try {
        const stat=fs.lstatSync(file);
        const prior=store.query('SELECT details FROM extraction WHERE path=?').get(file) as {details:string}|null;
        const wantsOCR=ocr&&(path.extname(file).toLowerCase()==='.pdf'||IMAGE_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase()));
        // Final outcomes (text, or no text in these bytes) are reused; transient failures are retried. OCR re-reads what OCR has not seen.
        if(cached&&FINAL_STATUSES.has(cached.status)&&sameFile(cached,stat)&&(!wantsOCR||prior&&String(JSON.parse(prior.details).method).endsWith('-ocr'))) {
          reused++;if(cached.seen!==source.stamp)touched.push(file);return;
        }
      } catch(error) {if(!['ENOENT','EACCES','EPERM'].includes(errorCode(error)))throw error;}
      processed++;batch.push(file);
      if(batch.length>=limit)await flush(source.stamp,()=>{markTouched();checkpoint();});
    };
    const markTouched=()=>{for(const file of touched.splice(0))store.query('UPDATE files SET seen=? WHERE path=?').run(source.stamp,file);};
    if(cursor<source.stat.size) {
      const input=fs.createReadStream(indexPathFor(index),{start:cursor,highWaterMark:256*1024});
      const lines=createInterface({input,crlfDelay:Infinity});
      try {
        for await(const file of lines) {
          if(processed>=maxFiles||performance.now()>=deadline){stopped=true;break;}
          cursor=Math.min(source.stat.size,cursor+Buffer.byteLength(file)+1);
          await visit(file);
        }
      } finally {lines.close();input.destroy();}
    }
    if(!stopped)for(;addition<source.delta.additions.length;) {
      if(processed>=maxFiles||performance.now()>=deadline){stopped=true;break;}
      const file=source.delta.additions[addition];addition++;
      await visit(file);
    }
    if(batch.length)await flush(source.stamp,()=>{});
    const current=stampOf(index)===source.stamp;
    const done=!stopped&&current;
    transaction(store,()=>{
      markTouched();checkpoint();setMeta(store,'complete',done?1:0);
      if(done) {
        const old="SELECT path FROM files WHERE seen<>?";
        if(hasGrams(store))store.query(`DELETE FROM grams WHERE rowid IN (SELECT id FROM doc_ids WHERE path IN (${old}))`).run(source.stamp);
        store.query(`DELETE FROM bodies WHERE rowid IN (SELECT id FROM doc_ids WHERE path IN (${old}))`).run(source.stamp);
        store.query(`DELETE FROM doc_ids WHERE path IN (${old})`).run(source.stamp);
        store.query('DELETE FROM files WHERE seen<>?').run(source.stamp);
        store.exec('DELETE FROM extraction WHERE path NOT IN (SELECT path FROM files)');
      }
    });
    const status=contentStatus(index);
    return {...status,processed,reused,skipped:status.skipped,pending:done?0:1,remainingUnknown:!done};
  } finally {db?.close();release();}
}

function fuzzyMatches(value:string,token:string) {
  if(token.startsWith("'"))return value.includes(token.slice(1).toLowerCase());
  return token.toLowerCase().split('|').some(term=>{let position=0;for(const c of term){position=value.indexOf(c,position);if(position<0)return false;position++;}return true;});
}
const UNION_LIMIT=256;
/** Substring hits from the trigram index, mapped back to cached files. Every term needs 3+ characters. */
function gramHits(db:Database,expression:string,seen:string,limit:number) {
  return db.query(`WITH hits AS (SELECT rowid AS id,bm25(grams) AS rank FROM grams WHERE grams MATCH ? ORDER BY rank LIMIT ?)
    SELECT f.*,hits.rank AS rank,hits.id AS bodyId FROM hits JOIN doc_ids d ON d.id=hits.id JOIN files f ON f.path=d.path
    WHERE f.seen=? AND f.status='ok' ORDER BY hits.rank,f.path`).all(expression,limit,seen) as (FileRow&{rank:number;bodyId:number})[];
}
const substringTerms=(terms:string[])=>terms.length>0&&terms.every(t=>[...t].length>=3);
/** A short excerpt around the first occurrence, for hits found only as part of a longer word. */
function excerpt(body:string,text:string) {
  const at=body.toLowerCase().indexOf(text.toLowerCase());
  const from=Math.max(0,at-80),piece=at<0?body.slice(0,200):body.slice(from,at+text.length+120);
  return ((at>80?'… ':'')+piece.replace(/\s+/g,' ').trim()+' …').trim();
}
const ftsQuote=(s:string)=>'"'+s.replaceAll('"','""')+'"';
type ContentCandidates={paths:string[];note?:string};

// Opt-in only: bounded lookups in existing indexes. Never read source bodies or
// start an indexing job. The path backend intersects the result with its scope.
export async function contentCandidates(index:string,pq:ParsedQuery,opts:EngineOpts):Promise<ContentCandidates> {
  const groups=bodyTermGroups(pq);
  if(!groups.length)return {paths:[]};
  if(groups.flat().some(t=>!/[\p{L}\p{N}]/u.test(t.text)||Buffer.byteLength(t.text)>512))
    return {paths:[],note:'Content search needs a word or phrase; showing filename matches.'};
  if(fs.existsSync(contentPath(index))){
    try{
      const db=openCache(index,true);
      try {
        db.exec('PRAGMA busy_timeout=50; BEGIN');
        const seen=getMeta(db,'source');
        if(seen){
          const expression=groups.map(g=>'('+g.map(t=>ftsQuote(t.text)).join(' OR ')+')').join(' AND ');
          // FTS defines word/phrase boundaries. Verify requested case on the
          // cached text, not on the files, and only for the bounded set.
          const exact=groups.some(g=>g.some(t=>t.exact));
          const rows=db.query(`SELECT f.*,bodies.rowid AS bodyId FROM bodies JOIN files f ON f.path=bodies.path
            WHERE bodies MATCH ? AND f.seen=? AND f.status='ok' LIMIT ?`).all(expression,seen,UNION_LIMIT+1) as (FileRow&{bodyId:number})[];
          // Whole words first, then the same terms inside longer words (German compounds such as Rechnungsnummer).
          if(rows.length<=UNION_LIMIT&&!pq.wholeWord&&gramsReady(db)&&substringTerms(groups.flat().map(t=>t.text))){
            const known=new Set(rows.map(r=>r.path));
            for(const row of gramHits(db,expression,seen,UNION_LIMIT+1))if(!known.has(row.path)){rows.push(row);if(rows.length>UNION_LIMIT)break;}
          }
          if(exact)db.function('fe_body_case',{deterministic:true},(body:string)=>Number(groups.every(g=>g.some(t=>wordMatch(body,t.text,t.exact)))));
          const check=exact?db.query('SELECT fe_body_case(body) AS ok FROM bodies WHERE rowid=?'):undefined;
          const paths:string[]=[],deadline=performance.now()+150;
          let limited=rows.length>UNION_LIMIT;
          for(const row of rows.slice(0,UNION_LIMIT)){
            if(performance.now()>deadline){limited=true;break;}
            if(check&&!check.get(row.bodyId)?.ok)continue;
            try{if(sameFile(row,fs.lstatSync(row.path)))paths.push(row.path);}catch{/* deleted or inaccessible */}
          }
          const current=seen===sourceStamp(fs.statSync(indexPathFor(index)),liveRevisionFor(index));
          const finished=current&&getMeta(db,'complete')==='1';
          const note=limited?`Content matches limited to ${UNION_LIMIT}; narrow the search.`:
            finished?'Includes locally indexed document text.':
              'Content index is incomplete or older; only verified cached text is included.';
          // While the own index is still being built, Spotlight fills the gaps on macOS (not merely after newer live changes).
          if(getMeta(db,'complete')!=='1'&&!limited&&process.platform==='darwin'){
            const extra=await spotlight(index,pq,opts,groups);
            const merged=[...new Set([...paths,...extra.paths])].slice(0,UNION_LIMIT);
            if(merged.length>paths.length)return {paths:merged,note:'Content index is still being prepared; Spotlight results are included.'};
          }
          return {paths,note};
        }
      }finally{db.close();}
    }catch{/* An unavailable cache must not block filename search. */}
  }
  return spotlight(index,pq,opts,groups);
}

async function spotlight(index:string,pq:ParsedQuery,opts:EngineOpts,groups:ReturnType<typeof bodyTermGroups>):Promise<ContentCandidates> {
  // Only pass known-safe literal text to the existing system index. More
  // elaborate literals and whole-word matching need the local document cache.
  if(process.platform!=='darwin'||pq.wholeWord||groups.flat().some(t=>!/^([\p{L}\p{M}\p{N}_. -]){3,120}$/u.test(t.text)))
    return {paths:[],note:'No usable document text index for this search; showing filename matches.'};
  const roots=scopePaths(index,opts),within=roots.length===1&&roots[0]!=='/'?['-onlyin',roots[0]]:[];
  const expression=groups.map(g=>'('+g.map(t=>`kMDItemTextContent == "*${t.text}*"${t.exact?'':'c'}`).join(' || ')+')').join(' && ');
  return new Promise(resolve=>{
    try {
      track(execFile('/usr/bin/mdfind',['-0',...within,expression],{timeout:600,maxBuffer:256*1024,killSignal:'SIGKILL',encoding:'utf8'},(error,stdout)=>{
        const paths=[...new Set(stdout.split('\0').slice(0,-1).filter(path.isAbsolute))].sort();
        const note=error&&!paths.length?'Spotlight contents unavailable; showing filename matches.':
          error||paths.length>UNION_LIMIT?`Spotlight content results are limited to ${UNION_LIMIT}; narrow the search.`:
            'Includes document text available in Spotlight; not all files are indexed.';
        resolve({paths:paths.slice(0,UNION_LIMIT),note});
      }));
    }catch{resolve({paths:[],note:'Spotlight contents unavailable; showing filename matches.'});}
  });
}

export async function searchContents(index:string,pq:ContentQuery,limit=300,offset=0) {
  const text=pq.content?.trim();
  if(!text||Buffer.byteLength(text)>512||!/[\p{L}\p{N}]/u.test(text)||/[\r\n\0]/.test(text))throw new Error('content: requires a literal word or phrase, at most 512 UTF-8 bytes');
  if(!Number.isInteger(limit)||limit<1||limit>1000||!Number.isInteger(offset)||offset<0||offset>100000000)throw new Error('Invalid content result page');
  if(pq.semantic||pq.mediaFilters.length)throw new Error('content: cannot be combined with audio similarity or media-property filters');
  const empty=(warning:string)=>({paths:[] as string[],snippets:[] as {path:string;text:string}[],complete:false,warnings:[warning],coverage:{matched:0},offset,nextOffset:null,snapshot:true,content:true});
  if(!fs.existsSync(contentPath(index)))return empty('Document content index has not been prepared. '+REMEDY);
  const source={stamp:stampOf(index)},db=openCache(index,true);
  db.exec('BEGIN');
  try {
    const seen=getMeta(db,'source');
    // A rebuilt path list fails closed; newer live changes keep the cache usable because every hit is re-verified below.
    if(seen!==source.stamp&&!sameBase(seen,source.stamp))return empty('Path snapshot changed; refresh document contents before searching them. '+REMEDY);
    const live=seen!==source.stamp;
    const since=live?changesSince(index,revisionOf(seen)):undefined;
    const unknown=(db.query("SELECT count(*) AS n FROM files WHERE seen=? AND status<>'ok'").get(seen) as {n:number}).n;
    // All FTS operators are escaped: the value is one literal phrase, never an FTS program.
    const phrase='"'+text.replaceAll('"','""')+'"';
    const candidates=db.query("SELECT f.*,snippet(bodies,1,'','',' … ',32) AS text,bm25(bodies) AS rank,bodies.rowid AS bodyId FROM bodies JOIN files f ON f.path=bodies.path WHERE bodies MATCH ? AND f.seen=? AND f.status='ok' ORDER BY bm25(bodies),f.path LIMIT ?").all(phrase,seen,MATCH_LIMIT+1) as (MatchRow&{bodyId:number})[];
    // Then the phrase inside longer words, ranked after every whole-word hit.
    if(candidates.length<=MATCH_LIMIT&&!pq.wholeWord&&gramsReady(db)&&substringTerms([text])){
      const known=new Set(candidates.map(r=>r.path));
      for(const row of gramHits(db,phrase,seen,MATCH_LIMIT+1-candidates.length))if(!known.has(row.path))candidates.push({...row,text:'',rank:row.rank+1e9});
    }
    const bounded=candidates.length>MATCH_LIMIT;
    const constraints=pq.constraints.map(c=>({pattern:new RegExp(c.pattern,'i'),negate:c.negate}));
    const favorites=pq.favorites?new Set(pq.favorites):undefined;
    const matches:MatchRow[]=[];let invalid=0;
    const deadline=performance.now()+8000;
    for(const row of candidates.slice(0,MATCH_LIMIT)) {
      if(performance.now()>deadline)throw new Error('Content search exceeded 8 seconds; narrow it with name:, in: or ext:');
      const normalized=row.path.normalize('NFC');
      if((favorites&&!favorites.has(row.path))||omitted(row.path,pq.omit)||!constraints.every(c=>c.pattern.test(normalized)!==c.negate)||!pq.fuzzy.every(t=>fuzzyMatches(normalized.toLowerCase(),t)))continue;
      if(!matchesSize(row.size,pq.sizeFilter)||(pq.dmFilter&&Date.now()-row.mtime>=pq.dmFilter.days*86400000))continue;
      if(since&&!since.visible(row.path)){invalid++;continue;}
      try {if(!sameFile(row,fs.lstatSync(row.path))){invalid++;continue;}} catch {invalid++;continue;}
      matches.push(row);
    }
    if(pq.sort&&pq.sort!=='relevance')matches.sort((a,b)=>compareSearchProperties(a,b,pq.sort));
    else if(pq.smart||pq.sort==='relevance')matches.sort((a,b)=>relevanceScore(a.path,pq)-relevanceScore(b.path,pq)||a.rank-b.rank||compareSearchProperties(a,b,'name'));
    const selected=matches.slice(offset,offset+limit),traversed=getMeta(db,'complete')==='1';
    const bodyOf=db.query('SELECT substr(body,1,100000) AS body FROM bodies WHERE rowid=?');
    for(const row of selected as (MatchRow&{bodyId?:number})[])if(!row.text&&row.bodyId!==undefined){const b=(bodyOf.get(row.bodyId) as {body:string}|null)?.body;if(b)row.text=excerpt(b,text);}
    if(stampOf(index)!==source.stamp)return empty('Path snapshot changed during document search. '+REMEDY);
    const warnings=[...(live?['Document text predates the latest file changes; changed documents are re-read on the next refresh.']:[]),'Cached document text only; refresh contents after edits. OCR is opt-in with fe content index --ocr. Hidden, binary, unsupported and oversized files are excluded. OCR and extracted text may contain errors; cached text is not exhaustive proof of current filesystem contents.'];
    const hasEvidence=!!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='extraction'").get();
    const extraction=hasEvidence?selected.map(row=>{const value=db.query('SELECT details FROM extraction WHERE path=?').get(row.path) as {details:string}|null;return {path:row.path,...(value?JSON.parse(value.details):{method:'legacy-unrecorded'})};}):[];
    if(unknown||invalid||!traversed||bounded)warnings.push(`Content coverage: ${unknown} skipped/unreadable, ${invalid} changed/missing matches${!traversed?', preparation unfinished':''}${bounded?', first 100000 FTS matches only':''}. ${REMEDY}`);
    return {paths:selected.map(r=>r.path),snippets:selected.map(r=>({path:r.path,text:r.text})),properties:selected.map(r=>({path:r.path,size:r.size,mtime:r.mtime,dir:0})),
      complete:false,warnings,extraction,coverage:{cachedSnapshotComplete:!live&&!unknown&&!invalid&&traversed&&!bounded,matched:bounded?null:matches.length,indexed:(db.query("SELECT count(*) AS n FROM files WHERE seen=? AND status='ok'").get(seen) as {n:number}).n,unknown,limited:bounded},
      offset,nextOffset:offset+selected.length<matches.length?offset+selected.length:null,snapshotId:`${source.stamp}:content:${getMeta(db,'revision')}`,snapshot:true,content:true};
  } finally {db.exec('ROLLBACK');db.close();}
}

export async function clearContents(index:string) {
  if(!fs.existsSync(contentPath(index)))return {cleared:true,indexed:0};
  const release=acquireLock(contentPath(index)+'.lock');
  let db:Database|undefined;
  try {
    db=openCache(index);const store=db;
    transaction(store,()=>{store.exec(`DELETE FROM bodies; DELETE FROM files; DELETE FROM extraction; DELETE FROM doc_ids; DELETE FROM meta;${hasGrams(store)?' DELETE FROM grams;':''}`);});
    store.exec('VACUUM');return {cleared:true,indexed:0};
  } finally {db?.close();release();}
}

/** Query-focused, late passages from the prepared full-text cache; no source document reads. */
export function meaningPassages(index:string,query:string,allowed:ReadonlySet<string>):{passages:{path:string;text:string}[];lexical:Map<string,number>} {
  const stop=new Set(('a an and are as at be by can do does for from has have how i in is it me my of on or our than that the their then these this to was we were what when where which who will with would '+
    'aber alle als am an auch auf aus bei bitte das dass dem den der des die diese dieser dieses ein eine einem einen einer eines es finde finden fuer für hat ich im ist kann mit nach nicht oder sich sie sind so suche ueber über um und uns von vor wann warum was welche welcher welches wie wir wo zum zur '+
    'bearbeitbare bearbeitbaren bearbeitbares editable datei dateien document documents dokument dokumente file files find guide locate report bericht beschrieben describes describing').split(/\s+/));
  const terms=[...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu)||[])].filter(t=>!stop.has(t)).sort((a,b)=>b.length-a.length).slice(0,32);
  if(!terms.length)return {passages:[],lexical:new Map()};
  const db=openCache(index,true);db.exec('PRAGMA cache_size=-256');
  try {
    const expression=terms.map(t=>'"'+t.replaceAll('"','""')+'"').join(' OR ');
    const rows=db.query("SELECT bodies.path,snippet(bodies,1,'','',' … ',40) AS text,bm25(bodies) AS rank FROM bodies JOIN files f ON f.path=bodies.path WHERE bodies MATCH ? AND f.seen=? AND f.status='ok' ORDER BY bm25(bodies),bodies.path LIMIT 200").all(expression,getMeta(db,'source')) as {path:string;text:string;rank:number}[];
    const lexical=new Map(rows.filter(row=>allowed.has(row.path)).map(row=>[row.path,-row.rank]));
    const locate=db.query('SELECT instr(body,?) AS position FROM bodies WHERE path=?');
    const selected:{path:string;text:string}[]=[];
    for(const row of rows){
      if(!allowed.has(row.path))continue;
      const late=row.text.split(' … ').map(text=>text.trim()).filter(Boolean).map(text=>({text,position:(locate.get(text,row.path) as {position:number}|null)?.position||0,hits:terms.filter(t=>text.toLowerCase().includes(t)).length})).filter(p=>p.position>4900).sort((a,b)=>b.hits-a.hits);
      for(const part of late.slice(0,2)){const text=part.text.replace(/\s+/g,' ').trim();if(text)selected.push({path:row.path,text:text.slice(0,700)});if(selected.length>=12)break;}
      if(selected.length>=12)break;
    }
    return {passages:selected,lexical};
  }finally{db.close();}
}
