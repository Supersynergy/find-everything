import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn, execFileSync, type ChildProcess} from 'node:child_process';
import {socketRequest} from '../src/socket';
import http from 'node:http';

// Measurement pauses (vmmap) can exceed the HTTP server keepalive timeout.
// Each independent probe uses a fresh socket instead of reusing a stale Bun agent socket.
http.globalAgent=new http.Agent({keepAlive:false});

const root='/Users/master/BASE/data/fe-app-memory-20261114';
const previous='/Users/master/BASE/data/fe-instantfind-app-20261114';
const app='/Users/master/Applications/Find Everything.app';
const hash=(p:string)=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read=(name:string):any=>JSON.parse(fs.readFileSync(path.join(root,name),'utf8'));
const save=(name:string,value:unknown)=>fs.writeFileSync(path.join(root,name),JSON.stringify(value,null,2),{mode:0o600,flag:'wx'});
const delay=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
interface ProcessRow {pid:number;parent:number;rssMiB:number;command:string}
function tree(pid:number):ProcessRow[]{
 const rows=execFileSync('ps',['-axo','pid=,ppid=,rss=,comm='],{encoding:'utf8'}).trim().split('\n').map(line=>{const m=line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)!;return {pid:+m[1],parent:+m[2],rssMiB:+m[3]/1024,command:m[4]};});
 const ids=new Set([pid]);let n=0;while(n!==ids.size){n=ids.size;for(const row of rows)if(ids.has(row.parent))ids.add(row.pid);}return rows.filter(r=>ids.has(r.pid));
}
function memory(pid:number,physical=false){
 const processes=tree(pid),footprints=physical?processes.map(row=>{
  const text=execFileSync('vmmap',['-summary',String(row.pid)],{encoding:'utf8',maxBuffer:2*1024**2});
  const m=text.match(/^Physical footprint:\s*([\d.]+)([KMG])/m);assert(m,'Missing physical footprint');
  return {pid:row.pid,miB:+m[1]*({K:1/1024,M:1,G:1024}[m[2]]!)};
 }):[];
 return {at:new Date().toISOString(),rssMiB:processes.reduce((n,r)=>n+r.rssMiB,0),physicalMiB:physical?footprints.reduce((n,r)=>n+r.miB,0):null,processes,footprints};
}
// Isolated copies have distinct inode/ctime snapshot IDs. Compare all result data;
// preserve each snapshot separately and bind both corpora in the preparation record.
const signature=(r:any)=>createHash('sha256').update(JSON.stringify([r.paths,r.scores,r.snippets,r.properties,r.coverage,r.nextOffset])).digest('hex');
const search=(socket:string,index:string,q:string,offset=0)=>socketRequest(socket,'/v1/search?'+new URLSearchParams({index,q,limit:'20',offset:String(offset)})) as Promise<any>;
const health=(socket:string)=>socketRequest(socket,'/health') as Promise<any>;
const median=(xs:number[])=>{const s=xs.slice().sort((a,b)=>a-b);return (s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2;};
const productionFiles=()=>execFileSync('git',['ls-files','src','runtime/instantfind','app/FileEvents.swift'],{encoding:'utf8'}).trim().split('\n').filter(p=>/\.(ts|tsx|py|swift)$/.test(p));
function sourceFingerprint(){const h=createHash('sha256');for(const p of productionFiles())h.update(p).update(fs.readFileSync(p));return h.digest('hex');}
const phase=process.argv[2];
if(phase==='prepare'){
 fs.mkdirSync(root,{recursive:true,mode:0o700});
 const corpus=path.join(root,'live-corpus');fs.mkdirSync(corpus,{recursive:true});
 for(let i=0;i<2000;i++)fs.writeFileSync(path.join(corpus,`project-note-${i}.txt`),`Project note ${i}: document search freshness and recovery.\n`);
 for(const arm of ['baseline','smol']){
  const base=path.join(root,arm),cache=path.join(base,'cache'),config=path.join(base,'config');fs.mkdirSync(cache,{recursive:true});fs.mkdirSync(config,{recursive:true});
  for(const file of fs.readdirSync(previous+'/fixture/cache'))if(!file.includes('-wal')&&!file.includes('-shm'))fs.copyFileSync(previous+'/fixture/cache/'+file,path.join(cache,file));
  for(const file of fs.readdirSync('/Users/master/.cache/hypersearch'))if(/^(index|content|meaning|search)-instantfind-projects\.(txt|json|sqlite)$/.test(file))fs.copyFileSync('/Users/master/.cache/hypersearch/'+file,path.join(cache,file));
  const old=JSON.parse(fs.readFileSync(previous+'/fixture/config/indexes.json','utf8'));
  const project=JSON.parse(fs.readFileSync('/Users/master/.config/find-everything/indexes.json','utf8')).indexes.find((i:any)=>i.name==='instantfind-projects');
  old.indexes.push(project,{name:'freshness',paths:[corpus],includeHidden:true,includeIgnored:true});fs.writeFileSync(path.join(config,'indexes.json'),JSON.stringify(old));
  const env={...process.env,FE_DATA_DIR:cache,FE_CONFIG_DIR:config,FE_INSTANTFIND_WORKER:path.resolve('runtime/instantfind/worker.py')};
  execFileSync(root+'/fe-'+arm,['index','--index','freshness'],{env,timeout:30000,stdio:'pipe'});
  // Copying path snapshots changes inode/ctime. Rebuild provenance through the
  // normal refresh path, reusing unchanged extracted text and document vectors.
  for(const index of ['large-real','instantfind-projects'])for(const kind of ['content','instantfind'])execFileSync(root+'/fe-'+arm,[kind,'index','--index',index,'--max-files','10000','--seconds','30'],{env,timeout:45000,stdio:'pipe'});
 }
 save('prepared.json',{at:new Date().toISOString(),sourceWorker:hash('runtime/instantfind/worker.py'),binaries:Object.fromEntries(['baseline','smol'].map(a=>[a,hash(root+'/fe-'+a)]))});
 console.log('Prepared isolated paired service data');
}else if(phase==='run'){
 const services:{arm:string;child:ChildProcess;socket:string}[]=[];
 const arms=process.argv[3]?[process.argv[3]]:['baseline','smol'];
 assert(arms.every(a=>['baseline','smol','relief','low-memory'].includes(a)));
 const result:any={at:new Date().toISOString(),prepared:read('prepared.json'),arms:{}};
 try{
  for(const arm of arms){
   // Reuse the stopped smol experiment's prepared copy: copying its path snapshot
   // again would change inode/ctime and correctly invalidate content provenance.
   const base=root+'/'+(['relief','low-memory'].includes(arm)?'smol':arm);fs.chmodSync(base,0o700);
   const socket=base+'/s.sock',child=spawn(root+'/fe-'+arm,['serve','--socket',socket,'--parent','--live','--live-index','freshness'],{stdio:['ignore','ignore','pipe'],env:{...process.env,FE_DATA_DIR:base+'/cache',FE_CONFIG_DIR:base+'/config',FE_INSTANTFIND_WORKER:path.resolve('runtime/instantfind/worker.py'),...(arm==='low-memory'?{FE_INDEX_GUARDIAN:root+'/fe-events-low-memory'}:{}),FE_FAVORITES_FILE:root+'/pins.json',FE_LEARNING_FILE:root+'/learning.json'}});
   let errors='';child.stderr?.on('data',d=>{errors=(errors+d).slice(-2000);fs.appendFileSync(root+'/'+arm+'-service.log',d);});services.push({arm,child,socket});
   const started=performance.now();for(let attempt=0;;attempt++){try{await health(socket);break;}catch{if(attempt>=100||child.exitCode!==null)throw Error('Startup failed '+errors);await delay(100);}}
   result.arms[arm]={startupMs:performance.now()-started,binaryHash:hash(root+'/fe-'+arm),workerHash:hash('runtime/instantfind/worker.py'),sourceFingerprint:sourceFingerprint(),rows:[]};
  }
  const cases=[...JSON.parse(fs.readFileSync(previous+'/fixture/cases-frozen.json','utf8')).cases.map((c:any)=>({...c,index:'large-real'})),...JSON.parse(fs.readFileSync(previous+'/project-cases-frozen.json','utf8')).cases.map((c:any)=>({...c,index:'instantfind-projects'}))];
  for(let i=0;i<cases.length;i++){
   const c=cases[i];for(const service of i%2?services.slice().reverse():services){
    const start=performance.now(),data=await search(service.socket,c.index,'meaning:'+JSON.stringify(c.query)+' '+c.filter),ms=performance.now()-start;
    assert(data.paths?.length,'Search failed '+JSON.stringify(data));const next=await search(service.socket,c.index,'meaning:'+JSON.stringify(c.query)+' '+c.filter,10);
    result.arms[service.arm].rows.push({id:c.id,index:c.index,ms,signature:signature(data),nextSignature:signature(next),top1:c.expected.includes(data.paths[0]),top3:data.paths.slice(0,3).some((p:string)=>c.expected.includes(p)),top20:data.paths.some((p:string)=>c.expected.includes(p)),modelPid:data.runtime?.pid});
   }
  }
  await delay(3000);
  for(const s of services){
   const rows=result.arms[s.arm].rows;result.arms[s.arm].medianMs=median(rows.map((r:any)=>r.ms));
   result.arms[s.arm].health=await health(s.socket);result.arms[s.arm].memory=memory(s.child.pid!,true);
  }
  save(arms.length===1?arms[0]+'-service.json':'paired-service.json',result);console.log(JSON.stringify(Object.fromEntries(services.map(s=>[s.arm,{medianMs:result.arms[s.arm].medianMs,memory:result.arms[s.arm].memory.rssMiB,physical:result.arms[s.arm].memory.physicalMiB}]))));
 }finally{for(const s of services)s.child.kill('SIGTERM');}
}else if(phase==='snapshot'){
 const name=process.argv[3];assert(/^[a-z0-9-]+$/.test(name));
 const socket='/Users/master/.cache/hypersearch/run/search.sock',meta=JSON.parse(fs.readFileSync(socket+'.json','utf8'));
 save(name+'.json',{...memory(meta.ownerPid,true),health:await health(socket),workerHash:hash(app+'/Contents/Resources/instantfind/worker.py'),cliHash:hash(app+'/Contents/Helpers/fe')});console.log('Saved '+name);
}else if(phase==='verify'){
 const baseline=read('paired-service.json').arms.baseline,candidate=read('low-memory-service.json').arms['low-memory'];
 assert.equal(baseline.rows.length,80);assert.deepEqual(baseline.rows.map((r:any)=>[r.id,r.signature,r.nextSignature]),candidate.rows.map((r:any)=>[r.id,r.signature,r.nextSignature]));
 assert(candidate.memory.rssMiB<baseline.memory.rssMiB,'No service RSS gain');assert(candidate.memory.physicalMiB<=baseline.memory.physicalMiB,'Physical memory regressed');
 const before=read('baseline-full.json'),after=read('candidate-full.json'),idleMemory=read('candidate-after-idle.json');
 assert(after.rssMiB<before.rssMiB&&idleMemory.rssMiB<before.rssMiB);assert(after.physicalMiB<before.physicalMiB&&idleMemory.physicalMiB<before.physicalMiB);
 const newBefore=read('baseline-new.json'),newAfter=read('candidate-new.json');assert.equal(newBefore.rows.length,12);assert.deepEqual(newBefore.rows.map((r:any)=>[r.paths,r.scores]),newAfter.rows.map((r:any)=>[r.paths,r.scores]));
 assert.deepEqual(read('baseline-path.json').rows.map((r:any)=>r.data.paths),read('candidate-path.json').rows.map((r:any)=>r.data.paths));
 const fresh=read('freshness.json');assert(fresh.passed&&fresh.events.length===4);const stress=read('installed-stress.json');assert(stress.files===2048&&stress.created.present===1&&stress.deleted.present===0&&stress.deleted.revision>stress.created.revision);
 const start=read('idle-start.json'),idle=read('idle-result.json');assert.equal(start.clock,'Python time.monotonic_ns; kernel clock shared across processes');assert(idle.elapsedMs>=660000&&idle.uncachedQuery);assert.equal(idle.modelPid,start.modelPid);
 for(const key of ['pid','starts','completed','canceled'])assert.equal(idle.before.search[key],start.health.search[key]);
 assert(idle.before.search.active===0&&idle.before.search.queued===0&&idle.before.search.residentMeaning);
 assert(idle.after.search.starts===idle.before.search.starts&&idle.after.search.canceled===idle.before.search.canceled&&idle.after.search.completed===idle.before.search.completed+1);
 const build=read('build-manifest.json'),deployment=read('deployment.json');assert.equal(sourceFingerprint(),build.sourceFingerprint);assert.equal(hash(root+'/fe-baseline'),read('prepared.json').binaries.baseline);assert.equal(hash(root+'/fe-low-memory'),build.cliHash);assert.equal(hash(root+'/fe-events-low-memory'),build.eventsHash);
 assert.equal(hash(app+'/Contents/Helpers/fe'),deployment.after.cliHash);assert.equal(hash(app+'/Contents/Helpers/fe-events'),deployment.after.eventsHash);assert.equal(hash(app+'/Contents/Resources/instantfind/worker.py'),build.workerHash);assert.equal(after.cliHash,deployment.after.cliHash);assert.equal(idleMemory.cliHash,deployment.after.cliHash);
 assert(read('installed-code-parity.json').passed);execFileSync('codesign',['--verify','--deep','--strict',app]);
 const {meaningStatus}=await import('../src/instantfind');const status=meaningStatus('instantfind-projects');assert(status.ready&&status.documents===36&&status.chunks===184);
 const {Database}=await import('bun:sqlite'),db=new Database('/Users/master/.cache/hypersearch/content-instantfind-projects.sqlite',{readonly:true});
 try{const rows=db.query("SELECT * FROM files WHERE status='ok'").all() as {path:string;size:number;mtime:number;ctime:number;ino:number;device:number}[];assert.equal(rows.length,36);for(const r of rows){const s=fs.statSync(r.path);assert(s.isFile()&&s.size===r.size&&s.mtimeMs===r.mtime&&s.ctimeMs===r.ctime&&s.ino===r.ino&&s.dev===r.device,'Stale document: '+r.path);}}finally{db.close();}
 console.log(JSON.stringify({passed:true,known:80,newTasks:12,serviceRssMiB:[baseline.memory.rssMiB,candidate.memory.rssMiB],appRssMiB:[before.rssMiB,after.rssMiB,idleMemory.rssMiB],idleMs:idle.elapsedMs}));
}else throw Error('Use prepare|run|snapshot NAME|verify');
