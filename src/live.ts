import * as fs from "fs";
import * as path from "path";
import {cachedFileProperties,searchIndexPath,syncSearch} from './path-search';
import {readCreatedMs} from './creation-time';
import { spawn, execFile } from "child_process";
import { promisify } from "util";
import { createInterface } from "readline";
import { Database } from "bun:sqlite";
import { acquireLock, CONFIG_DIR } from "./catalog";
import { FD, HOME, INDEX_DIR, indexStatus, track } from "./engine";
import { openLive, livePath, LIVE_PATH_LIMIT, liveMergeThreshold, mergeLiveBatch } from "./delta";
import { repairMedia, mediaPath } from "./media";
import { refreshSounds } from "./semantic";
import {recoverPublishedCompaction} from './compaction-recovery';
import {initDirectoryRetries,eligibleDirectory,queueDirectory,recoverDirectory,seedScanDirectories} from './targeted-rescan';
const exec = promisify(execFile);
const under = (p: string, root: string) => p === root || p.startsWith(root.endsWith("/") ? root : root + "/");
const globCache = new Map<string, { match(path: string): boolean }>();
function compiledGlob(pattern: string) {
  let g = globCache.get(pattern);
  if (!g) {
    if (globCache.size >= 512) globCache.clear();
    g = new Bun.Glob(pattern);
    globCache.set(pattern, g);
  }
  return g;
}
function excluded(p:string,root:string,patterns:string[]) {
  const relative=path.relative(root,p),parts=relative.split(path.sep);
  return patterns.some(e=>e.startsWith('/') ? relative===e.slice(1)||relative.startsWith(e.slice(1)+'/') : compiledGlob(e).match(relative)||parts.some(part=>compiledGlob(e).match(part)));
}
declare const Bun: { Glob: new (pattern: string) => { match(path: string): boolean }; gc(force:boolean):number };
// Linux: inotify helper shipped by the window app package, same protocol as the macOS FSEvents helper.
const LINUX_HELPER = path.resolve(path.dirname(process.execPath), "../lib/find-everything/fe-events");
const helper = () => process.env.FE_EVENTS_HELPER || (process.platform === "linux" ? (fs.existsSync(LINUX_HELPER) ? LINUX_HELPER : "") : path.join(HOME,"Applications/Find Everything.app/Contents/Helpers/fe-events"));
type Event = { path: string; flags: number; scopes?:string[] };

const DRAIN_BUDGET_MS=300,DRAIN_INTERVAL_MS=250;
const SYSTEM_TEMP_PREFIXES=['/private/var/folders/','/var/folders/','/private/tmp/','/tmp/'];
const isSystemTempForScope=(p:string,roots:string[])=>
  SYSTEM_TEMP_PREFIXES.some(prefix=>p.startsWith(prefix)&&!roots.some(r=>r===prefix.slice(0,-1)||r.startsWith(prefix)));
type Scheduled={ready:(root:string)=>void;stage:(label:string)=>void};
export async function startLive(names?: string[], delay = 300,canSyncSearch:(()=>boolean)|false=()=>true,scheduled?:Scheduled) {
  fs.mkdirSync(INDEX_DIR,{recursive:true,mode:0o700});
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Live updates need macOS or Linux");
  const binary = helper(); if (!binary) throw new Error(process.platform === "linux" ? "Live updates need the fe-events helper from the find-everything-app package. Without it, refresh with: fe index --index NAME" : "macOS fe-events helper is required for persistent incremental indexing");
  scheduled?.stage('journal open');
  const release=acquireLock(livePath()+".lock");
  let db:Database;
  try{
    db=openLive();
    initDirectoryRetries(db);
  }catch(e){release();throw e;}
  let draining = false;
  let stopped = false, running = false, timer: ReturnType<typeof setTimeout> | undefined, jobsTimer: ReturnType<typeof setTimeout> | undefined;
  let child: ReturnType<typeof spawn>, lines: ReturnType<typeof createInterface>;
  let scopeList: ReturnType<typeof indexStatus> = [];
  const siblings = new Map<string,Set<string>>();
  const overlayCounts = new Map<string,number>();
  let countsVersion = -1;
  const cursorSavedAt = new Map<string,number>();
  const threshold=liveMergeThreshold();
  let maintenance:ReturnType<typeof setTimeout>|undefined;
  let relief:ReturnType<typeof setTimeout>|undefined;
  function releaseIdleMemory(){
    clearTimeout(relief);
    relief=setTimeout(()=>{
      relief=undefined;
      if(stopped||running||recovering||queue.size||mergeScopes.size)return;
      // Release scratch pages after work, preserving the journal, watcher and cursors.
      db.exec('PRAGMA shrink_memory');Bun.gc(true);
    },2000);relief.unref();
  }
  const mergeScopes=new Set<string>();
  function scheduleMerge(wait=25){
    if(scheduled||stopped||maintenance||!mergeScopes.size)return;
    maintenance=setTimeout(()=>{
      maintenance=undefined;
      const name=mergeScopes.values().next().value;
      if(!name)return;
      mergeScopes.delete(name);
      try{
        const removed=mergeLiveBatch(db,name);
        const cached=overlayCounts.get(name);
        if(cached!==undefined)overlayCounts.set(name,Math.max(0,cached-removed));
        if(db.query('SELECT 1 FROM merge_queue WHERE scope=?').get(name))mergeScopes.add(name);

      }catch(e){
        mergeScopes.add(name);
        console.error('fe: '+String(e.message).slice(0,300));
        scheduleMerge(30000);return;
      }
      scheduleMerge();
    },wait);
  }
  // Repairs can enqueue a watermark through another connection while this watcher
  // is idle. Schedule only when pending retries exist, at their earliest due time.
  let recovering=false;
  let recoveryIndex=0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleRetry(){
    clearTimeout(retryTimer);retryTimer=undefined;
    if(scheduled||stopped||recovering||!scopeList.length)return;
    try{
      const placeholders=scopeList.map(()=>'?').join(',');
      const row=db.query(`SELECT min(max(r.retryAt,coalesce(t.retryAt,0))) AS due FROM directory_retries r LEFT JOIN directory_retry_providers t ON t.scope=r.scope AND t.provider=r.provider WHERE r.scope IN (${placeholders})`).get(...scopeList.map(s=>s.name)) as {due:number|null}|null;
      if(row?.due===null||row?.due===undefined)return;
      const wait=Math.max(200,Math.min(60_000,row.due-Date.now()));
      retryTimer=setTimeout(()=>{
        retryTimer=undefined;
        if(scheduled||stopped||recovering||!scopeList.length)return;
        const scopes=scopeList;
        for(let n=0;n<scopes.length;n++){
          const scope=scopes[recoveryIndex++%scopes.length];
          if(!db.query('SELECT 1 FROM directory_retries WHERE scope=? AND retryAt<=? LIMIT 1').get(scope.name,Date.now()))continue;
          recovering=true;
          void recoverDirectory(db,scope).catch(e=>console.error('fe: directory recovery: '+String(e.message).slice(0,200))).finally(()=>{
            recovering=false;overlayCounts.clear();
            if(stopped&&!running){db.close();release();}
            else scheduleRetry();
          });
          return;
        }
        scheduleRetry();
      },wait);
      retryTimer.unref();
    }catch(e){console.error('fe: directory retry schedule: '+String((e as Error).message).slice(0,200));}
  }
  // A prepared lookup that trails the journal catches up in short, bounded slices.
  // Only schedule a follow-up slice while backlog work actually remains.
  function scheduleDrain(wait=DRAIN_INTERVAL_MS){
    if(!canSyncSearch||scheduled||stopped||drainTimer)return;
    drainTimer=setTimeout(()=>{
      drainTimer=undefined;
      if(!canSyncSearch||scheduled||stopped||draining)return;
      if(!canSyncSearch()){scheduleDrain(DRAIN_INTERVAL_MS);return;}
      draining=true;
      let more=false;
      try{for(const scope of scopeList)if(scope.exists&&syncSearch(scope.name,false,DRAIN_BUDGET_MS)){more=true;break;}}
      catch(e){console.error(`fe: lookup catch-up paused: ${String((e as Error).message).slice(0,200)}`);}
      finally{draining=false;}
      if(more)scheduleDrain(DRAIN_INTERVAL_MS);
    },wait);
    drainTimer.unref();
  }
  const discovery=setInterval(()=>{
    if(scheduled||stopped)return;
    try{
      for(const row of db.query('SELECT scope FROM merge_queue').all() as {scope:string}[]){
        if(scopeList.some(s=>s.name===row.scope))mergeScopes.add(row.scope);
      }
      scheduleMerge();
      if(!retryTimer&&!recovering&&scopeList.length)scheduleRetry();
    }catch(e){console.error('fe: could not read pending live merges: '+String((e as Error).message).slice(0,300));}
  },5000);discovery.unref();
  const markMerge=(name:string,revision:number)=>{
    db.query('INSERT OR IGNORE INTO merge_queue VALUES (?,?)').run(name,revision);
    mergeScopes.add(name);
  };
  const priorChange = db.query('SELECT present,revision,tree FROM changes WHERE scope=? AND path=?');
  const mergedChange=db.query('SELECT present,revision,tree FROM merged_changes WHERE scope=? AND path=?');
  const newestBarrier=db.query('SELECT revision FROM tree_barriers WHERE scope=? AND path=? UNION ALL SELECT revision FROM changes WHERE scope=? AND path=? AND tree=1 ORDER BY revision DESC LIMIT 1');
  function alreadyPresent(scope:string,p:string) {
    const prior=priorChange.get(scope,p)??mergedChange.get(scope,p);
    if(!prior?.present)return false;
    for(let parent=path.dirname(p);;parent=path.dirname(parent)){
      if((newestBarrier.get(scope,parent,scope,parent)?.revision??-1)>prior.revision)return false;
      if(parent===path.dirname(parent))return true;
    }
  }
  const queue = new Map<string, { uuid?: string; cursor?: string; gap?: string; events: Map<string,Event> }>();
  const stop = () => { if (stopped) return; stopped = true; clearTimeout(timer); clearTimeout(jobsTimer); clearTimeout(maintenance); clearTimeout(relief); clearInterval(discovery); clearTimeout(retryTimer); clearTimeout(drainTimer); child?.kill("SIGKILL"); lines?.close(); catalogWatch?.close(); indexWatch?.close(); if (!running&&!recovering) { db.close(); release(); } };
  process.once("exit",stop);
  let catalogWatch: fs.FSWatcher, indexWatch: fs.FSWatcher;
  const problem = (name: string, text: string) => db.query("UPDATE scopes SET problem=? WHERE name=? AND (problem IS NULL OR problem<>?)").run(text,name,text);
  function scheduleJobs(fallbackMs?:number){
    clearTimeout(jobsTimer);jobsTimer=undefined;
    if(scheduled||stopped||running)return;
    try{
      const row=db.query("SELECT min(retryAt) AS next FROM jobs WHERE failures<3").get() as {next:number|null}|null;
      if(row?.next===null||row?.next===undefined)return;
      const wait=Math.max(fallbackMs??1000,Math.min(60_000,row.next-Date.now()));
      jobsTimer=setTimeout(()=>void jobs(),wait);
      jobsTimer.unref();
    }catch{/* ignore during shutdown */}
  }
  async function jobs() {
    if (scheduled || stopped || running) return;
    running = true;
    try {
      const rows = db.query("SELECT scope,path FROM jobs WHERE failures<3 AND retryAt<=? LIMIT 8").all(Date.now());
      for (const scope of new Set(rows.map(r => r.scope))) {
        const paths = rows.filter(r => r.scope === scope).map(r => r.path);
        const cloud=path.join(HOME,'Library','CloudStorage');
        const scopeObj=scopeList.find(s=>s.name===scope);
        const hasMediaDb=fs.existsSync(mediaPath(scope));
        for(let i=paths.length-1;i>=0;i--){
          const p=paths[i];
          if(under(p,cloud)||(scopeObj&&isSystemTempForScope(p,scopeObj.paths))||(!hasMediaDb&&!fs.existsSync(p))){
            db.query('DELETE FROM jobs WHERE scope=? AND path=?').run(scope,p);
            paths.splice(i,1);
          }
        }
        if(paths.length){
          try {
            const r = await repairMedia(scope,8,4,paths);
            const sounds = !r.pending ? await refreshSounds(scope,paths) : undefined;
            if (!r.pending && !sounds?.pending) db.transaction(() => { for (const p of paths) db.query("DELETE FROM jobs WHERE scope=? AND path=?").run(scope,p); })();
          } catch (e) {
            db.transaction(() => { for(const p of paths) db.query("UPDATE jobs SET failures=failures+1,retryAt=? WHERE scope=? AND path=?").run(Date.now()+30000,scope,p); })();
            problem(scope, `Metadata update pending: ${e.message}`);
          }
        }
        if (!db.query("SELECT 1 FROM jobs WHERE scope=? AND failures<3 LIMIT 1").get(scope)) db.query("UPDATE scopes SET problem=NULL WHERE name=? AND problem LIKE 'Metadata update pending:%'").run(scope);
      }
    } finally {
      running = false;
      if (stopped) { if(!recovering){db.close();release();} }
      else {
        scheduleFlush();
        releaseIdleMemory();
        scheduleJobs(1000);
      }
    }
  }
  async function accepted(p: string, scope: typeof scopeList[number]): Promise<boolean> {
    const opts = scope.options, root = scope.paths.find(r => under(p,r));
    if (!root) return false;
    const relative = path.relative(root,p), parts = relative.split(path.sep);
    const exclusions = scope.exclusions;
    if ((!opts.includeHidden && parts.some(s => s.startsWith("."))) || excluded(p,root,exclusions)) return false;
    if (opts.includeIgnored) return true;
    // fd evaluates the same inherited ignore rules; --max-depth prevents a subtree walk.
    const parent = path.dirname(p);
    const cacheKey = scope.name+":"+parent;
    if (siblings.has(cacheKey)) return siblings.get(cacheKey)!.has(p);
    try {
      const args = ["--absolute-path","--color=never","--print0","--threads","1","--max-depth","1","--hidden"];
      for (const e of exclusions) args.push("--exclude",e);
      const task = exec(FD,[...args,"--", "", parent],{timeout:2000,maxBuffer:2*1024*1024,killSignal:"SIGKILL"}); track(task.child);
      const allowed = new Set((await task).stdout.split("\0").map(x => x.replace(/\/$/,"")));
      siblings.set(cacheKey,allowed); return allowed.has(p);
    } catch (e) {
      try {fs.lstatSync(parent);} catch(statError) {if(statError.code==='ENOENT'||statError.code==='ENOTDIR')return false;}
      throw new Error(`Ignore check failed: ${e.message}`);
    }
  }
  async function subtree(p: string, scope: typeof scopeList[number]) {
    const opts = scope.options, args = ["--absolute-path","--color=never","--print0","--show-errors","--threads","1"];
    if (opts.includeHidden) args.push("--hidden"); if (opts.includeIgnored) args.push("--no-ignore");
    if(scheduled)args.push("--max-results","2049");
    for (const e of scope.exclusions) args.push("--exclude",e);
    const task = exec(FD,[...args,"--","",p],{timeout:scheduled?700:5000,maxBuffer:8*1024*1024,killSignal:"SIGKILL"}); track(task.child);
    const complete=await task;if(complete.stderr)throw Error('Subtree scanner reported an incomplete listing: '+complete.stderr.slice(-180));
    const paths = complete.stdout.split("\0").filter(Boolean).map(x => x.replace(/\/$/,""));
    if (paths.length > (scheduled?2048:20000)) throw new Error("Changed subtree exceeds 20000 paths; explicit reconciliation required");
    return paths;
  }
  async function rescan(p:string,scope:typeof scopeList[number],changes:Map<string,{present:number;tree:number}>) {
    let paths:string[];
    try {paths=await subtree(p,scope);}
    catch(error){
      // Temporary directories can vanish or become files after lstat. Their
      // current state is authoritative; a genuine unreadable directory is a gap.
      let now:fs.Stats;
      try {now=fs.lstatSync(p);}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR'){changes.set(p,{present:0,tree:1});return;}throw e;}
      if(now.isDirectory())throw error;
      changes.set(p,{present:1,tree:1});return;
    }
    // Replace only after a successful, complete scan. Adding alone leaves
    // deleted descendants visible after coalesced directory notifications.
    changes.set(p,{present:scope.paths.includes(p)?0:1,tree:1});
    for(const sub of paths)changes.set(sub,{present:1,tree:0});
  }
  function scheduleFlush() {
    if (running || stopped || timer || !queue.size) return;
    timer = setTimeout(() => { timer = undefined; void flush(); },delay);
  }
  async function flush() {
    if (stopped) return;
    if (running) return;
    running = true;
    siblings.clear();
    const batch = [...queue]; queue.clear();
    try {
      while(batch.length) {
        const [root,message]=batch[0];
        const affected = scopeList.filter(s => s.paths.includes(root));
        const staged: {scope:typeof scopeList[number];changes:Map<string,{present:number;tree:number}>;retries:Set<string>;gap?:string}[] = [];
        const unique = message.events;
        for (const scope of affected) {
          let nextYield = performance.now()+25;
          const changes = new Map<string,{present:number;tree:number}>();
          const retries=new Set<string>();
          let gap = message.gap;
          for (const event of unique.values()) {
            if (event.scopes && !(event.flags & (1|2|4|8|16|32|64|128)) && !event.scopes.includes(scope.name)) continue;
            if (performance.now() >= nextYield) {
              await new Promise<void>(resolve => setImmediate(resolve));
              if (stopped) return;
              nextYield = performance.now()+25;
            }
            const p = event.path.replace(/\/$/,"") || "/", flags = event.flags;
            if (!path.isAbsolute(p) || !under(p,root)) { gap = "Invalid event path"; continue; }
            if (flags & (2|4|8|32|64|128)) { gap = "Filesystem journal gap/root change; explicit reconciliation required"; continue; }
            // The provider may report an entire disconnected mount as absent.
            // Only a successful parent listing can prove a cloud child vanished.
            const cloud=path.join(HOME,'Library','CloudStorage');
            if(under(p,cloud)){
              if(flags&16)continue;
              const provider=p.slice(cloud.length+1).split('/')[0];
              if(!provider){gap='CloudStorage root changed; provider roots require verification';continue;}
              const providerRoot=path.join(cloud,provider);
              const target=(p===providerRoot || ((flags&1)&&!(flags&(512|2048))))?p:path.dirname(p);
              if(eligibleDirectory(scope,target))retries.add(target);
              continue;
            }
            // MustScanSubDirs only asks for a fresh scan of that directory. Rescanning it
            // keeps the scope exact; marking it as drifted made every reconcile end in a
            // gap marker that only another full rebuild could have cleared.
            if (flags & 1) {
              const configuredRoot=scope.paths.includes(p);
              if(!(configuredRoot&&p!=='/')&&!eligibleDirectory(scope,p)){
                if(scope.paths.includes(p))gap='Scope root requires explicit reconciliation';
                continue;
              }
              let directory = false;
              try { directory = fs.lstatSync(p).isDirectory(); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") changes.set(p,{present:0,tree:1});else if(configuredRoot)gap='Configured root unavailable: '+e.code;else retries.add(p); }
              if (directory) { try { await rescan(p,scope,changes); } catch (e) { if(configuredRoot)gap=String(e.message).slice(0,300);else retries.add(p); } }
              continue;
            }
            if (flags & 16 || !scope.paths.some(r => under(p,r))) continue; // HistoryDone
            const relative = path.relative(scope.paths.find(r => under(p,r))!,p);
            const exclusions = scope.exclusions;
            if ((!scope.options.includeHidden&&relative.split(path.sep).some(part=>part.startsWith('.'))) || excluded(p,scope.paths.find(r=>under(p,r))!,exclusions)) continue;
            // A lookup may update its own database on each query. Keep membership
            // events, but do not feed its continuously changing properties back into it.
            const membership = !!(flags & (256|512|2048));
            if (!membership && path.dirname(p)===INDEX_DIR &&
                /^(?:live|(?:counts|search|media|sound)-[a-zA-Z0-9_-]+)\.sqlite(?:-journal|-wal|-shm|\.lock)?$/.test(path.basename(p))) continue;
            if (!scope.options.includeIgnored && [".gitignore",".ignore",".fdignore"].includes(path.basename(p))) {
              const baseline = scope.scanStartedAt ? Date.parse(scope.scanStartedAt) : Date.parse(scope.indexedAt || "")-120000;
              if (!fs.existsSync(p) || fs.statSync(p).mtimeMs >= baseline) gap = "Ignore rules changed; explicit reconciliation required";
              continue;
            }
            const media = /\.(mp3|wav|aac|flac|m4a|ogg|opus|aiff?|caf|wma|mp4|m4v|mov|mkv|png|jpe?g|webp)$/i.test(p);
            const propertyChange=!!(flags & (1024|4096))&&fs.existsSync(searchIndexPath(scope.name));
            if (!(flags & (256|512|2048)) && !media && !propertyChange) continue;
            let stat: fs.Stats | undefined;
            try { stat = fs.lstatSync(p); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") { gap = `Cannot read changed path: ${e.code}`; continue; } }
            if (!stat) { changes.set(p,{present:0,tree:flags & 131072 ? 1 : 0}); continue; }
            let trackCreation=false;
            if(propertyChange&&!membership){
              try {
                const old=cachedFileProperties(scope.name,p,true),current=stat.isSymbolicLink()?fs.statSync(p):stat;
                trackCreation=old?.createdMs!==undefined;
                if(old?.size===current.size&&old.mtime===current.mtimeMs&&old.dir===Number(current.isDirectory())&&(!trackCreation||old.createdMs===readCreatedMs(p)))continue;
              }catch(e){gap=`File property cache pending: ${String(e.message).slice(0,300)}`;}
            }
            if (!stat.isDirectory() && !media && !propertyChange && alreadyPresent(scope.name,p)) continue;
            let included=false;
            try {included=await accepted(p,scope);} catch(e) {gap=`Ignore check failed for ${scope.name}: ${String(e.message).slice(0,500)}`;continue;}
            if(!included){
              try {fs.lstatSync(p);} catch(e) {if(e.code==='ENOENT'||e.code==='ENOTDIR')changes.set(p,{present:0,tree:stat.isDirectory()?1:0});else gap=`Cannot confirm changed path: ${e.code}`;}
              continue;
            }
            if (stat.isDirectory() && !(flags & (256|2048))) {
              if(trackCreation)changes.set(p,{present:1,tree:0});
              continue;
            }
            if (stat.isDirectory() && scope.paths.includes(p)) { gap="Root directory replaced; explicit reconciliation required"; continue; }
            changes.set(p,{present:1,tree:0});
            if (stat.isDirectory()) {
              try { await rescan(p,scope,changes); }
              catch (e) { retries.add(p); }
            }
          }
          staged.push({scope,changes,retries,gap});
        }
        // Path deltas, durable metadata jobs and the shared root cursor commit together.
        const now = performance.now();
        const historyDone = [...message.events.values()].some(e => e.flags & 16);
        const checkpointDue = now - (cursorSavedAt.get(root) ?? 0) >= 60_000;
        let savedCursor = false;
        db.transaction(() => {
          const version = db.query('PRAGMA data_version').get().data_version;
          if (countsVersion !== version) { overlayCounts.clear(); countsVersion = version; }
          for (const item of staged) {
            const {scope,changes} = item;
            if(item.retries.size){
              const stamp=db.query('SELECT stamp FROM scopes WHERE name=?').get(scope.name).stamp;
              for(const p of item.retries)queueDirectory(db,scope,p,stamp,'event');
            }
            db.query("UPDATE scopes SET problem=NULL WHERE name=? AND problem LIKE 'Incremental update failed:%'").run(scope.name);
            let count = overlayCounts.get(scope.name);
            const revision = db.query("SELECT revision FROM scopes WHERE name=?").get(scope.name).revision + 1;
            for (const [p,c] of changes) {
              const hot=priorChange.get(scope.name,p);
              const old=hot??mergedChange.get(scope.name,p);
              if(!c.present&&!c.tree&&old?.present===0){changes.delete(p);continue;}
              // Keep the subtree watermark when a later exact event replaces this row.
              if(hot?.tree&&!c.tree)db.query('INSERT INTO tree_barriers VALUES (?,?,?) ON CONFLICT(scope,path) DO UPDATE SET revision=max(revision,excluded.revision)').run(scope.name,p,hot.revision);
              if(!scheduled)count??=db.query('SELECT count(*) AS n FROM changes WHERE scope=?').get(scope.name).n as number;
              // Scheduled windows write new records directly to the durable
              // layer, without counting or compacting the old hot journal.
              const table=(scheduled||count!>=LIVE_PATH_LIMIT)&&!hot?'merged_changes':'changes';
              db.query(`INSERT INTO ${table} VALUES (?,?,?,?,?) ON CONFLICT(scope,path) DO UPDATE SET present=excluded.present,tree=excluded.tree,revision=excluded.revision`).run(scope.name,p,c.present,c.tree,revision);
              if(table==='merged_changes'&&(c.tree||old?.tree))db.query('INSERT INTO tree_barriers VALUES (?,?,?) ON CONFLICT(scope,path) DO UPDATE SET revision=max(revision,excluded.revision)').run(scope.name,p,c.tree?revision:old.revision);
              if(table==='changes'&&!hot&&count!==undefined)count++;
              if (!scheduled && !under(p,path.join(HOME,'Library','CloudStorage')) && !isSystemTempForScope(p,scope.paths) && fs.existsSync(mediaPath(scope.name))) {
                if (c.tree && !c.present) {
                  const media = new Database(mediaPath(scope.name),{readonly:true});
                  const prefix=p.replace(/\/$/,'')+'/';
                  try { for (const r of media.query("SELECT path FROM files WHERE path>=? AND path<?").all(prefix,prefix.slice(0,-1)+'0')) db.query("INSERT OR IGNORE INTO jobs(scope,path) VALUES (?,?)").run(scope.name,r.path); } finally { media.close(); }
                }
                if (/\.(mp3|wav|aac|flac|m4a|ogg|opus|aiff?|caf|wma|mp4|m4v|mov|mkv|png|jpe?g|webp)$/i.test(p)) db.query("INSERT INTO jobs(scope,path) VALUES (?,?) ON CONFLICT(scope,path) DO UPDATE SET failures=0,retryAt=0").run(scope.name,p);
              }
            }
            if(count!==undefined){
              overlayCounts.set(scope.name,count);
              if(count>=threshold)markMerge(scope.name,revision);
            }
            if (!changes.size) { if (item.gap) problem(scope.name,item.gap); continue; }
            db.query("UPDATE scopes SET revision=?,lastChange=?,pid=? WHERE name=?").run(revision,new Date().toISOString(),process.pid,scope.name);
            if (item.gap) problem(scope.name,item.gap);
          }
          if ((staged.some(s => s.changes.size || s.retries.size || s.gap) || historyDone || checkpointDue) && message.cursor && message.uuid) {
            savedCursor = true;
            db.query("INSERT INTO streams VALUES (?,?,?) ON CONFLICT(root) DO UPDATE SET uuid=excluded.uuid,cursor=excluded.cursor WHERE cursor<>excluded.cursor OR uuid<>excluded.uuid").run(root,message.uuid,message.cursor);
          }
        })();
        batch.shift();
        scheduleMerge();
        if (savedCursor) cursorSavedAt.set(root,now);
        for (const {scope,changes} of staged) {
          if (changes.size) {
            try {if(canSyncSearch&&canSyncSearch()&&syncSearch(scope.name,false,DRAIN_BUDGET_MS))scheduleDrain();}catch(e){console.error(`fe: fast lookup will catch up on query: ${String(e.message).slice(0,300)}`);}
            console.error(`fe: refreshed ${scope.name} incrementally (${changes.size} paths)`);
          }
        }
        if(staged.some(s=>s.retries.size))scheduleRetry();
      }
    } catch (e) { overlayCounts.clear();
      // Keep the uncommitted packet ahead of a newer cursor for the same root.
      for(const [root,older] of batch){
        const newer=queue.get(root);
        if(!newer){queue.set(root,older);continue;}
        for(const [p,event] of older.events){
          const current=newer.events.get(p);
          if(!current)newer.events.set(p,event);
          else{current.flags|=event.flags;current.scopes=current.scopes&&event.scopes?[...new Set([...current.scopes,...event.scopes])]:undefined;}
        }
        newer.gap??=older.gap;
      }
      for(const s of scopeList)try{db.query("UPDATE scopes SET problem=? WHERE name=? AND problem IS NULL").run(`Incremental update failed: ${e.message}`,s.name);}catch{}
      console.error('fe: retrying uncommitted filesystem packet: '+String(e.message).slice(0,300));
      if(!stopped&&!timer)timer=setTimeout(()=>{timer=undefined;void flush();},1000); }
    finally {
      running = false;
      if (stopped) { if(!recovering){db.close();release();} }
      else {
        // Give pending metadata work a turn before a continuous stream starts the next flush.
        if(!scheduled)scheduleJobs(delay);
        scheduleFlush();
        releaseIdleMemory();
      }
    }
  }
  function configure() {
    overlayCounts.clear();mergeScopes.clear();
    child?.kill("SIGKILL"); lines?.close();
    scheduled?.stage('saved roots');
    scopeList = indexStatus().filter(s => s.exists && (!names || names.includes(s.name))).filter(s=>{
      if(!scheduled)return true;
      const stat=fs.statSync(path.join(INDEX_DIR,`index-${s.name}.txt`));
      const previous=db.query('SELECT stamp FROM scopes WHERE name=?').get(s.name)?.stamp;
      // Never purge a potentially multi-gigabyte journal during a scheduled start.
      if(previous&&previous!==`${stat.mtimeMs}:${stat.size}`){
        console.error(`fe: ${s.name}: scheduled journal skipped after snapshot replacement`);return false;
      }
      return true;
    });
    const roots = [...new Set(scopeList.flatMap(s => s.paths))];
    if(scheduled&&roots.includes("/")){roots.splice(roots.indexOf("/"),1);roots.unshift("/");}
    if (roots.length > 64) throw new Error("At most 64 independent live roots supported");
    if(!scheduled)for(const s of scopeList)recoverPublishedCompaction(path.join(INDEX_DIR,`index-${s.name}.txt`));
    // Take the journal write lock before reading filesystem stamps. A publisher
    // holds the same lock while swapping files, so reconfiguration cannot erase
    // post-watermark events using an earlier observation of the path snapshot.
    db.exec('BEGIN IMMEDIATE');
    try { for (const s of scopeList) {
      const stat=fs.statSync(path.join(INDEX_DIR,`index-${s.name}.txt`));
      const stamp = `${stat.mtimeMs}:${stat.size}`, old = db.query("SELECT stamp FROM scopes WHERE name=?").get(s.name);
      if(scheduled&&old?.stamp&&old.stamp!==stamp)throw Error('Snapshot changed during scheduled startup');
      if (old?.stamp !== stamp) {
        for(const table of ['changes','merged_changes','tree_barriers','merge_queue','directory_retries','directory_retry_seeds','directory_retry_providers'])db.query('DELETE FROM '+table+' WHERE scope=?').run(s.name); db.query("DELETE FROM jobs WHERE scope=?").run(s.name);
        for (const root of s.paths) db.query("DELETE FROM streams WHERE root=?").run(root);
      }
      if(scheduled)db.query("INSERT OR IGNORE INTO scopes(name,stamp,pid) VALUES (?,?,?)").run(s.name,stamp,process.pid);
      else db.query("INSERT INTO scopes(name,stamp,pid) VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET stamp=excluded.stamp,pid=excluded.pid,problem=CASE WHEN stamp<>excluded.stamp THEN NULL ELSE problem END").run(s.name,stamp,process.pid);
      if(!s.configurationChanged&&!db.query("SELECT 1 FROM directory_retry_seeds WHERE scope=? AND stamp=? AND source='scan'").get(s.name,stamp)){
        const meta=JSON.parse(fs.readFileSync(path.join(INDEX_DIR,'index-'+s.name+'.json'),'utf8'));
        seedScanDirectories(db,s,stamp,'scan',Array.isArray(meta.retryDirectories)?meta.retryDirectories:[]);
      }
      if(!scheduled){
        const count=db.query('SELECT count(*) AS n FROM changes WHERE scope=?').get(s.name).n;
        overlayCounts.set(s.name,count);
        if(db.query('SELECT 1 FROM merge_queue WHERE scope=?').get(s.name))mergeScopes.add(s.name);
        else if(count>=threshold)markMerge(s.name,db.query('SELECT revision FROM scopes WHERE name=?').get(s.name).revision);
      }
      if (s.options.includeIgnored) db.query("UPDATE scopes SET problem=NULL WHERE name=? AND problem='Ignore rules changed; explicit reconciliation required'").run(s.name);
    } db.exec('COMMIT'); }catch(error){if(db.inTransaction)db.exec('ROLLBACK');throw error;}
    scheduleMerge();
    if(scheduled&&!roots.length)throw Error('No current scope to watch in the scheduled window');
    if (!roots.length) return;
    const config = roots.map(root => {
      const old = db.query("SELECT uuid,cursor FROM streams WHERE root=?").get(root);
      const targets=scopeList.filter(s=>s.paths.includes(root)).map(s=>({name:s.name,paths:s.paths,since:s.scanStartedAt ? Date.parse(s.scanStartedAt)/1000 : Date.parse(s.indexedAt || new Date().toISOString())/1000-120}));
      const since = Math.min(...targets.map(t=>t.since));
      // A shared watcher may suppress only exclusions common to every target.
      // Root/path-specific rules remain in the per-index event filter.
      const exclusions=scopeList.filter(s=>s.paths.includes(root)).map(s=>s.exclusions);
      const common=exclusions[0].filter(e=>!e.includes('/')&&exclusions.every(rules=>rules.includes(e)));
      return { path:root,since,...old,targets,excludes:common };
    });
    scheduled?.stage('native event stream');
    child = track(spawn(binary,[],{stdio:["pipe","pipe","pipe"]}));
    child.stdin.end(JSON.stringify({roots:config}));
    lines = createInterface({input:child.stdout}); let log = "";
    child.stderr.on("data",d => log=(log+d).slice(-1000));
    child.on("error",e => { for (const s of scopeList) problem(s.name,e.message); });
    const current = child;
    child.on("close",code => { if (!stopped && child === current) for (const s of scopeList) problem(s.name,`Event stream stopped (${code}): ${log}`); });
    lines.on("line",line => {
      try {
        if (line.length > 1024*1024) throw new Error("Event batch too large");
        const m = JSON.parse(line); if (!roots.includes(m.root)) throw new Error("Unexpected event root");
        if (m.ready) {
          console.error(`fe: watching ${m.root} using ${process.platform === "linux" ? "inotify" : "persistent FSEvents"}`);
          if(!roots.includes('/')||m.root==='/')scheduled?.ready(m.root);
          // A restart of the service is not lost data: drop only the marker the
          // previous helper left behind, keep gap/overlay problems.
          for (const s of scopeList) if (s.paths.includes(m.root)) db.query("UPDATE scopes SET problem=NULL WHERE name=? AND problem LIKE 'Event stream stopped (%'").run(s.name);
        }
        const previous = queue.get(m.root), events = previous?.events || new Map<string,Event>();
        // Replays often repeat metadata events thousands of times for one path.
        // Bound distinct pending paths, retaining every flag and target scope.
        for(const event of (m.events || []) as Event[]){
          const old=events.get(event.path);
          events.set(event.path,{...event,flags:event.flags|(old?.flags||0),scopes:old ? (old.scopes&&event.scopes ? [...new Set([...old.scopes,...event.scopes])] : undefined) : event.scopes});
        }
        if (events.size > 20000) { events.clear(); m.gap="Event backlog exceeds budget; explicit reconciliation required"; }
        queue.set(m.root,{uuid:m.uuid,cursor:m.cursor || previous?.cursor,gap:m.gap || previous?.gap,events});
        // Schedule from the first event; continuous filesystem activity must not starve commits.
        scheduleFlush();
      } catch (e) { for (const s of scopeList) problem(s.name,e.message); }
    });
    if(!scheduled){scheduleJobs(delay);scheduleRetry();scheduleDrain(0);}
  }
  let configTimer: ReturnType<typeof setTimeout>;
  const reconfigure = () => { clearTimeout(configTimer); configTimer=setTimeout(() => { if (running) { reconfigure(); return; } try { configure(); } catch(e) { for(const s of scopeList) problem(s.name,e.message); } },500); };
  try {
    configure();
    if(scheduled)return stop;
    if (fs.existsSync(CONFIG_DIR)) catalogWatch = fs.watch(CONFIG_DIR,(_e,file) => { if (file === "indexes.json") reconfigure(); });
    indexWatch = fs.watch(INDEX_DIR,(_e,file) => { if (/^index-.+\.json$/.test(String(file))) reconfigure(); });
  } catch(e) { stop(); throw e; }
  return () => { clearTimeout(configTimer); stop(); };
}
