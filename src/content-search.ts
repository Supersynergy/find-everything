import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {execFile} from 'node:child_process';
import {Database} from 'bun:sqlite';
import {acquireLock,validateName} from './catalog';
import {ocrDocument,officeText} from './linux-extract';
import {INDEX_DIR,indexPathFor,scopePaths,findBin,track,matchesSize,compareSearchProperties,type EngineOpts,type ParsedQuery} from './engine';
import {deltaFor,liveRevisionFor} from './delta';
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
export type ContentOptions={ocr?:boolean;maxPages?:number};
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
  if(!readonly)db.exec(`PRAGMA secure_delete=ON; PRAGMA max_page_count=131072;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,size INTEGER,mtime REAL,ctime REAL,ino INTEGER,device INTEGER,status TEXT,seen TEXT);
    CREATE INDEX IF NOT EXISTS content_seen ON files(seen,status);
    CREATE TABLE IF NOT EXISTS extraction(path TEXT PRIMARY KEY,details TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS bodies USING fts5(path UNINDEXED,body,tokenize='unicode61 remove_diacritics 2');`);
  return db;
}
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
function sameFile(row:FileRow,stat:fs.Stats) {
  return stat.isFile()&&row.size===stat.size&&row.mtime===stat.mtimeMs&&row.ctime===stat.ctimeMs&&row.ino===stat.ino&&row.device===stat.dev;
}
function errorCode(error:unknown):string {return error instanceof Error&&'code' in error?String(error.code):'';}

async function converted(bytes:Buffer,command:string,args:string[],timeout:number,signal?:AbortSignal,env?:NodeJS.ProcessEnv):Promise<string> {
  return new Promise((resolve,reject)=>{
    const child=track(execFile(command,args,{encoding:'utf8',maxBuffer:TEXT_LIMIT,timeout,killSignal:'SIGKILL',signal,env},(error,stdout)=>{
      if(error)reject(new Error(errorCode(error)==='ENOENT'?'Document text extractor is unavailable':'Document extraction failed, timed out, or exceeded 2 MiB'));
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
      const result=helper?JSON.parse(await converted(bytes,helper,['--ocr-json','--max-pages',String(options.maxPages??32)],timeout,signal))
        :process.platform==='linux'?await ocrDocument(bytes,ext,options.maxPages??32,timeout,signal):null;
      if(!result)return {status:'ocr-unavailable',text:'',stat};
      if(result.version!==1||typeof result.text!=='string'||!Array.isArray(result.pages)||!result.pages.length||result.pages.length>(options.maxPages??32)||result.pages.some((p:any,i:number)=>p.page!==i+1||!['ocr','embedded+ocr'].includes(p.method)))throw new Error('Invalid OCR evidence');
      text=result.text;evidence={method:helper?'vision-ocr':'tesseract-ocr',pages:result.pages,version:1};
    }else if(ext==='pdf') {
      const helper=process.env.FE_CONTENT_HELPER??[path.join(path.dirname(fs.realpathSync(process.execPath)),'fe-content-probe'),path.resolve(__dirname,'../app/.build/fe-content-probe')].find(p=>fs.existsSync(p));
      if(helper)text=await converted(bytes,helper,[],timeout,signal);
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
    const current=!!stamp&&sourceState(index).stamp===stamp;
    const traversed=getMeta(db,'complete')==='1';
    return {exists:true,indexed:counts.indexed,skipped:counts.total-counts.indexed,pending:traversed?0:1,complete:current&&traversed&&counts.total===counts.indexed,snapshotCurrent:current};
  } finally {db.close();}
}

/** Bounded export of already extracted text; never opens source document bodies. */
export function readCachedContent(index:string,limit:number) {
  if(!Number.isInteger(limit)||limit<1||limit>10000)throw new Error('Use 1–10000 cached documents');
  if(!fs.existsSync(contentPath(index)))throw new Error('Prepare document text first: fe content index --index NAME');
  const source=sourceState(index),db=openCache(index,true);db.exec('BEGIN');
  try {
    if(getMeta(db,'source')!==source.stamp)throw new Error('Document cache is stale; run fe content index first');
    const records=db.query("SELECT f.*,substr(b.body,1,6000) AS text FROM files f JOIN bodies b ON f.path=b.path WHERE f.seen=? AND f.status='ok' ORDER BY f.path LIMIT ?").all(source.stamp,limit+1) as CachedContentRecord[];
    const revision=getMeta(db,'revision'),complete=getMeta(db,'complete')==='1';
    if(sourceState(index).stamp!==source.stamp)throw new Error('Document snapshot changed during export');
    return {records:records.slice(0,limit),limited:records.length>limit,complete,snapshot:`${source.stamp}:content:${revision}`};
  }finally{db.exec('ROLLBACK');db.close();}
}
export function contentSnapshotId(index:string):string|null {
  if(!fs.existsSync(contentPath(index)))return null;
  const source=sourceState(index),db=openCache(index,true);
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
  signal?.throwIfAborted();
  const source=sourceState(index); // An existing path snapshot is mandatory. No implicit index or walk.
  fs.mkdirSync(INDEX_DIR,{recursive:true,mode:0o700});
  const release=acquireLock(contentPath(index)+'.lock');
  let db:Database|undefined;
  try {
    db=openCache(index);const store=db;
    if(getMeta(store,'source')!==source.stamp)transaction(store,()=>{setMeta(store,'source',source.stamp);setMeta(store,'cursor',0);setMeta(store,'addition',0);setMeta(store,'complete',0);});
    if(getMeta(store,'complete')==='1')transaction(store,()=>{setMeta(store,'cursor',0);setMeta(store,'addition',0);setMeta(store,'complete',0);});
    let cursor=Number(getMeta(store,'cursor')||0),addition=Number(getMeta(store,'addition')||0),processed=0,reused=0,skipped=0,stopped=false;
    const deadline=performance.now()+seconds*1000;
    const checkpoint=()=>{setMeta(store,'cursor',cursor);setMeta(store,'addition',addition);};
    const visit=async(file:string)=>{
      if(!file||file.endsWith('/')||!path.isAbsolute(file)||file.length>4096||/[\r\n\0]/.test(file)||!source.delta.visible(file))return;
      signal?.throwIfAborted();
      const cached=store.query('SELECT * FROM files WHERE path=?').get(file) as FileRow|null;
      try {
        const stat=fs.lstatSync(file);
        const prior=store.query('SELECT details FROM extraction WHERE path=?').get(file) as {details:string}|null;
        const wantsOCR=options.ocr&&(path.extname(file).toLowerCase()==='.pdf'||IMAGE_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase()));
        if(cached?.status==='ok'&&sameFile(cached,stat)&&(!wantsOCR||prior&&String(JSON.parse(prior.details).method).endsWith('-ocr'))) {
          reused++;if(cached.seen!==source.stamp)transaction(store,()=>{store.query('UPDATE files SET seen=? WHERE path=?').run(source.stamp,file);checkpoint();});return;
        }
      } catch(error) {if(!['ENOENT','EACCES','EPERM'].includes(errorCode(error)))throw error;}
      processed++;
      let result:{status:string;text:string;stat?:fs.Stats;evidence?:ExtractionEvidence};
      try {result=await extract(file,deadline,signal,options);}
      catch(error) {signal?.throwIfAborted();result={status:errorCode(error)==='ENOENT'?'missing':'unreadable-or-extractor-failed',text:''};}
      if(result.status!=='ok')skipped++;
      transaction(store,()=>{
        const stat=result.stat;
        store.query('DELETE FROM bodies WHERE path=?').run(file);
        store.query('DELETE FROM extraction WHERE path=?').run(file);
        store.query('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?)').run(file,stat?.size??0,stat?.mtimeMs??0,stat?.ctimeMs??0,stat?.ino??0,stat?.dev??0,result.status,source.stamp);
        if(result.status==='ok')store.query('INSERT INTO bodies(path,body) VALUES (?,?)').run(file,result.text);
        if(result.evidence)store.query('INSERT INTO extraction VALUES (?,?)').run(file,JSON.stringify(result.evidence));
        checkpoint();
      });
    };
    if(cursor<source.stat.size) {
      const input=fs.createReadStream(indexPathFor(index),{start:cursor,highWaterMark:65536});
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
    const current=sourceState(index).stamp===source.stamp;
    const done=!stopped&&current;
    transaction(store,()=>{
      checkpoint();setMeta(store,'complete',done?1:0);
      if(done) {
        store.query('DELETE FROM bodies WHERE path IN (SELECT path FROM files WHERE seen<>?)').run(source.stamp);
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
          const note=limited?`Content matches limited to ${UNION_LIMIT}; narrow the search.`:
            current&&getMeta(db,'complete')==='1'?'Includes locally indexed document text.':
              'Content index is incomplete or older; only verified cached text is included.';
          return {paths,note};
        }
      }finally{db.close();}
    }catch{/* An unavailable cache must not block filename search. */}
  }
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
  const source=sourceState(index),db=openCache(index,true);
  db.exec('BEGIN');
  try {
    if(getMeta(db,'source')!==source.stamp)return empty('Path snapshot changed; refresh document contents before searching them. '+REMEDY);
    const unknown=(db.query("SELECT count(*) AS n FROM files WHERE seen=? AND status<>'ok'").get(source.stamp) as {n:number}).n;
    // All FTS operators are escaped: the value is one literal phrase, never an FTS program.
    const phrase='"'+text.replaceAll('"','""')+'"';
    const candidates=db.query("SELECT f.*,snippet(bodies,1,'','',' … ',32) AS text,bm25(bodies) AS rank FROM bodies JOIN files f ON f.path=bodies.path WHERE bodies MATCH ? AND f.seen=? AND f.status='ok' ORDER BY bm25(bodies),f.path LIMIT ?").all(phrase,source.stamp,MATCH_LIMIT+1) as MatchRow[];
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
      try {if(!sameFile(row,fs.lstatSync(row.path))){invalid++;continue;}} catch {invalid++;continue;}
      matches.push(row);
    }
    if(pq.sort&&pq.sort!=='relevance')matches.sort((a,b)=>compareSearchProperties(a,b,pq.sort));
    else if(pq.smart||pq.sort==='relevance')matches.sort((a,b)=>relevanceScore(a.path,pq)-relevanceScore(b.path,pq)||a.rank-b.rank||compareSearchProperties(a,b,'name'));
    const selected=matches.slice(offset,offset+limit),traversed=getMeta(db,'complete')==='1';
    if(sourceState(index).stamp!==source.stamp)return empty('Path snapshot changed during document search. '+REMEDY);
    const warnings=['Cached document text only; refresh contents after edits. OCR is opt-in with fe content index --ocr. Hidden, binary, unsupported and oversized files are excluded. OCR and extracted text may contain errors; cached text is not exhaustive proof of current filesystem contents.'];
    const hasEvidence=!!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='extraction'").get();
    const extraction=hasEvidence?selected.map(row=>{const value=db.query('SELECT details FROM extraction WHERE path=?').get(row.path) as {details:string}|null;return {path:row.path,...(value?JSON.parse(value.details):{method:'legacy-unrecorded'})};}):[];
    if(unknown||invalid||!traversed||bounded)warnings.push(`Content coverage: ${unknown} skipped/unreadable, ${invalid} changed/missing matches${!traversed?', preparation unfinished':''}${bounded?', first 100000 FTS matches only':''}. ${REMEDY}`);
    return {paths:selected.map(r=>r.path),snippets:selected.map(r=>({path:r.path,text:r.text})),properties:selected.map(r=>({path:r.path,size:r.size,mtime:r.mtime,dir:0})),
      complete:false,warnings,extraction,coverage:{cachedSnapshotComplete:!unknown&&!invalid&&traversed&&!bounded,matched:bounded?null:matches.length,indexed:(db.query("SELECT count(*) AS n FROM files WHERE seen=? AND status='ok'").get(source.stamp) as {n:number}).n,unknown,limited:bounded},
      offset,nextOffset:offset+selected.length<matches.length?offset+selected.length:null,snapshotId:`${source.stamp}:content:${getMeta(db,'revision')}`,snapshot:true,content:true};
  } finally {db.exec('ROLLBACK');db.close();}
}

export async function clearContents(index:string) {
  if(!fs.existsSync(contentPath(index)))return {cleared:true,indexed:0};
  const release=acquireLock(contentPath(index)+'.lock');
  let db:Database|undefined;
  try {
    db=openCache(index);const store=db;
    transaction(store,()=>{store.exec('DELETE FROM bodies; DELETE FROM files; DELETE FROM extraction; DELETE FROM meta;');});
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
