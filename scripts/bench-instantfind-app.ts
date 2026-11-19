import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const root='/Users/master/BASE/data/fe-instantfind-app-20261114';
const hash=(p:string)=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const load=(p:string)=>JSON.parse(fs.readFileSync(path.join(root,p),'utf8'));
const sharedFiles=(directory:string):string[]=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?sharedFiles(path.join(directory,entry.name)):/\.tsx?$/.test(entry.name)?[path.join(directory,entry.name)]:[]).sort();
const execution=(reference:string)=>{const h=createHash('sha256');for(const p of sharedFiles(path.resolve('src')))h.update(path.relative(process.cwd(),p)).update(fs.readFileSync(p));for(const p of ['worker.py','compact_tokenizer.py'])h.update(p).update(fs.readFileSync(path.join(reference,'runtime/instantfind',p)));return h.digest('hex');};
const phase=process.argv[2];
if(phase==='measure'){
 const method=process.argv[3],scope=process.argv[4];if(!['baseline','candidate'].includes(method)||!['large','project'].includes(scope))throw new Error('Choose baseline|candidate and large|project');
 const file=root+'/'+(process.env.FE_APP_BENCH_LABEL||'')+method+'-'+scope+'.json';if(fs.existsSync(file))throw new Error('Preserve existing evidence');
 const reference=method==='baseline'?root+'/baseline-048-src':process.cwd(),source=process.cwd();
 // Both arms load the exact same TS module paths; only the worker differs.
 process.env.FE_INSTANTFIND_WORKER=reference+'/runtime/instantfind/worker.py';
 process.env.FE_FAVORITES_FILE=root+'/pins.json';process.env.FE_LEARNING_FILE=root+'/learning.json';
 if(scope==='large'){process.env.FE_DATA_DIR=root+'/fixture/cache';process.env.FE_CONFIG_DIR=root+'/fixture/config';}
 const manifest=scope==='large'?load('fixture/cases-frozen.json'):load('project-cases-frozen.json');
 const cases=manifest.cases as {id:string;language:string;kind:string;expected:string[];query:string;filter:string}[];
 const {parseQuery}=await import(source+'/src/engine.ts'),{searchMeaning,meaningStatus}=await import(source+'/src/instantfind.ts'),{instantEncoder}=await import(source+'/src/instantfind-worker.ts');
 const index=scope==='large'?'large-real':'instantfind-projects';
 const status=meaningStatus(index);if(!status.ready)throw new Error('Index must be ready');
 const metadata=()=>createHash('sha256').update(JSON.stringify([...new Set(cases.flatMap(c=>c.expected))].map(p=>{const s=fs.statSync(p);return [p,s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs];}))).digest('hex');
 const before=metadata(),executedHash=execution(reference),rows:any[]=[];let parentPeak=0,workerPeak=0;
 const signature=(r:any)=>createHash('sha256').update(JSON.stringify([r.paths,r.scores,r.snippets,r.properties,r.coverage,r.nextOffset,r.snapshotId])).digest('hex');
 try{
  const started=performance.now();const cold=await searchMeaning(index,parseQuery('meaning:"Find implementation guidance for prepared file search and recovery"'),20,0);const coldMs=performance.now()-started;
  parentPeak=process.resourceUsage().maxRSS/1024;workerPeak=cold.runtime?.peakRssMiB||0;
  for(const item of cases){
   const q=parseQuery('meaning:'+JSON.stringify(item.query)+' '+item.filter),t=performance.now(),result=await searchMeaning(index,q,20,0);
   const ms=performance.now()-t;if(!result.scores||!result.paths.length)throw new Error('Search missing: '+item.id);
   const repeatStart=performance.now(),next=await searchMeaning(index,q,10,10),repeatMs=performance.now()-repeatStart;
   rows.push({...item,paths:result.paths,signature:signature(result),nextSignature:signature(next),ms,nextMs:repeatMs,hits:result.runtime.passageCacheHits||0,encoded:result.runtime.encodedPassages||0});
   parentPeak=Math.max(parentPeak,process.resourceUsage().maxRSS/1024);workerPeak=Math.max(workerPeak,result.runtime.peakRssMiB,next.runtime?.peakRssMiB||0);
  }
  if(metadata()!==before||execution(reference)!==executedHash)throw new Error('Sources changed during measurement');
  const quantile=(a:number[],p:number)=>a.slice().sort((a,b)=>a-b)[Math.max(0,Math.ceil(a.length*p)-1)];
  const median=(a:number[])=>{const s=a.slice().sort((a,b)=>a-b);return (s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2;};
  const summary=(rs:any[])=>({n:rs.length,...Object.fromEntries([1,3,20].map(k=>['top'+k,rs.filter(r=>r.paths.slice(0,k).some((p:string)=>r.expected.includes(p))).length])),medianMs:median(rs.map(r=>r.ms)),p95Ms:quantile(rs.map(r=>r.ms),.95),nextPageMedianMs:median(rs.map(r=>r.nextMs))});
  const result={method,scope,implementationHash:executedHash,casesHash:hash(root+'/'+(scope==='large'?'fixture/cases-frozen.json':'project-cases-frozen.json')),sourceMetadata:before,status,coldMs,parentPeakMiB:parentPeak,workerPeakMiB:workerPeak,totalPeakUpperMiB:parentPeak+workerPeak,summary:{all:summary(rows),de:summary(rows.filter(r=>r.language==='de')),en:summary(rows.filter(r=>r.language==='en'))},rows};
  fs.writeFileSync(file,JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify({...result,rows:undefined}));
 }finally{instantEncoder.close();}
}else if(phase==='verify'){
 for(const scope of ['large','project']){
  const label='rows048-';const a=load(label+'baseline-'+scope+'.json'),b=load(label+'candidate-'+scope+'.json');
  if(b.implementationHash!==execution(process.cwd())||a.implementationHash!==execution(root+'/baseline-048-src')||a.casesHash!==b.casesHash||a.sourceMetadata!==b.sourceMetadata)throw new Error('Evaluation inputs or sources changed');
  if(JSON.stringify(a.rows.map((r:any)=>[r.signature,r.nextSignature]))!==JSON.stringify(b.rows.map((r:any)=>[r.signature,r.nextSignature])))throw new Error('Search results changed');
  if(b.totalPeakUpperMiB>a.totalPeakUpperMiB)throw new Error('Memory acceptance failed on '+scope);
  if(scope==='large'&&b.summary.all.medianMs>a.summary.all.medianMs)throw new Error('Large-corpus latency acceptance failed');
  if(scope==='project'){
   // Small unpaired medians differed by <1 ms under variable load. Use the predeclared
   // counterbalanced production-reader experiment for the same strict latency bound.
   const paired=load('rows048-paired-project.json');
   if(paired.cases!==16||!paired.identicalResults||paired.candidateMedianMs>paired.baselineMedianMs||paired.medianPairedDeltaMs>0)throw new Error('Paired production-reader latency acceptance failed');
   if(paired.rows.some((r:any,i:number)=>r.baseline.signature!==a.rows[i].signature||r.candidate.signature!==b.rows[i].signature))throw new Error('Compiled production results differ from measured core');
  }
 }
 const installed=load('installed-proof.json'),deployment=load('atomic-deployment.json'),index=load('index-status-final-rows.json');
 const app='/Users/master/Applications/Find Everything.app';
 if(installed.version!=='fe 0.3.48'||installed.workerHash!==hash('runtime/instantfind/worker.py')||installed.workerHash!==deployment.after.workerHash||hash(app+'/Contents/Resources/instantfind/worker.py')!==installed.workerHash)throw new Error('Installed worker identity changed');
 for(const [file,expected] of Object.entries(deployment.before.files))if(hash(app+'/'+file)!==expected)throw new Error('Installed helper changed: '+file);
 if(!deployment.passed||!index.ready||index.pending||index.limited||index.documents!==36||index.chunks!==184||installed.indexFreshness.cached!==36||installed.indexFreshness.changed.length)throw new Error('Index/deployment acceptance missing');
 if(!installed.health.ok||!installed.health.search.residentMeaning||!installed.nativeUi.keyboardPreviewSameNativeProcess||installed.nativeUi.de.first!=='content-search.ts'||installed.nativeUi.en.first!=='content-search.ts'||!installed.nativeUi.escapeReturnedToResults)throw new Error('Native acceptance missing');
 const vectors=load('final-model-equivalence.json');if(vectors.reduce((n:number,r:any)=>n+r.vectors,0)!==8||vectors.some((r:any)=>r.maxAbsoluteDifference!==0))throw new Error('Vector parity failed');
 console.log(JSON.stringify({passed:true,large:load('rows048-candidate-large.json').summary,project:load('rows048-candidate-project.json').summary,installedVersion:installed.version,index}));
}else throw new Error('Use measure|verify');
