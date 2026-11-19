import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const root='/Users/master/BASE/data/fe-instantfind-efficient-20261113';
const corpusRoot='/Users/master/BASE/data/fe-instantfind-quality-20261113';
process.env.FE_DATA_DIR=corpusRoot+'/cache';process.env.FE_CONFIG_DIR=corpusRoot+'/config';
process.env.FE_FAVORITES_FILE=root+'/pins.json';process.env.FE_LEARNING_FILE=root+'/learning.json';
const hash=(p:string)=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const files=['src/instantfind.ts','src/content-search.ts','src/instantfind-worker.ts','runtime/instantfind/worker.py'];
const implementation=()=>{const h=createHash('sha256');for(const f of files)h.update(fs.readFileSync(path.resolve(f)));return h.digest('hex');};
const load=(file:string)=>JSON.parse(fs.readFileSync(root+'/'+file,'utf8'));
const phase=process.argv[2];
if(phase==='validate'){
 for(const f of JSON.parse(fs.readFileSync(corpusRoot+'/corpus.json','utf8')).files)if(hash(f.path)!==f.sha256)throw new Error('Corpus source changed: '+f.path);
 console.log('Original corpus unchanged');
}else if(phase==='evaluate'){
 const method=process.argv[3],split=process.argv[4];
 if(!['baseline','candidate'].includes(method)||!['development','heldout','regression40','regression60','regressionNew40'].includes(split))throw new Error('Choose baseline|candidate and development|heldout|regression40|regression60');
 const prefix=process.env.FE_EFFICIENT_PREFIX||'',output=root+'/'+prefix+method+'-'+split+'.json';
 if(fs.existsSync(output))throw new Error('Preserve existing evaluation');
 if(split==='heldout'&&!fs.existsSync((process.env.FE_EFFICIENT_SELECTION||root+'/selection-frozen.json')))throw new Error('Freeze method before heldout evaluation');
 const checked=spawnSync(process.execPath,[import.meta.path,'validate'],{encoding:'utf8'});if(checked.status!==0)throw new Error(checked.stderr);
 const baseline=method==='baseline';process.env.FE_INSTANTFIND_WORKER=baseline?root+'/worker.py':path.resolve('runtime/instantfind/worker.py');
 const {instantEncoder}=await import('../src/instantfind-worker');
 try{
  const {parseQuery}=await import('../src/engine');
  const search=(await import(baseline?root+'/baseline-instantfind.ts':path.resolve('src/instantfind.ts'))).searchMeaning;
  const casesFile=split==='regression40'?corpusRoot+'/cases-passages-frozen.json':split==='regression60'?corpusRoot+'/cases-frozen.json':split==='regressionNew40'?root+'/cases-frozen.json':(process.env.FE_EFFICIENT_CASES||root+'/cases-frozen.json');
  const cases=JSON.parse(fs.readFileSync(casesFile,'utf8'))[split==='development'?'development':'heldout'];
  const coldStart=performance.now(),first=await search('large-real',parseQuery('meaning:"Find a project document about operating procedures and recovery"'),20,0);const coldMs=performance.now()-coldStart;
  const rows:any[]=[];let workerPeak=first.runtime?.peakRssMiB||0,parentPeak=process.resourceUsage().maxRSS/1024;
  for(const item of cases){
   const start=performance.now(),result=await search('large-real',parseQuery('meaning:'+JSON.stringify(item.query)+' '+item.filter),20,0);
   rows.push({...item,paths:result.paths,ms:performance.now()-start,passages:result.runtime?.refinedPassages,passageCacheHits:result.runtime?.passageCacheHits||0});
   workerPeak=Math.max(workerPeak,result.runtime?.peakRssMiB||0);parentPeak=Math.max(parentPeak,process.resourceUsage().maxRSS/1024);
  }
  const summary=(rs:any[])=>{const times=rs.map(r=>r.ms).sort((a,b)=>a-b);return {n:rs.length,...Object.fromEntries([1,3,20].map(k=>['top'+k,rs.filter(r=>r.paths.slice(0,k).some((p:string)=>r.expected.includes(p))).length])),mrr:rs.reduce((sum,r)=>{const i=r.paths.findIndex((p:string)=>r.expected.includes(p));return sum+(i<0?0:1/(i+1));},0)/rs.length,medianMs:(times[Math.floor((times.length-1)/2)]+times[Math.floor(times.length/2)])/2,p95Ms:times[Math.ceil(times.length*.95)-1]};};
  const result={method,split,implementationHash:baseline?hash(root+'/baseline-instantfind.ts'):implementation(),casesHash:hash(casesFile),corpusHash:hash(corpusRoot+'/corpus.json'),selectionHash:split==='heldout'?hash((process.env.FE_EFFICIENT_SELECTION||root+'/selection-frozen.json')):null,coldMs,parentPeakMiB:parentPeak,workerPeakMiB:workerPeak,totalPeakUpperMiB:parentPeak+workerPeak,summary:{all:summary(rows),de:summary(rows.filter(r=>r.language==='de')),en:summary(rows.filter(r=>r.language==='en')),...Object.fromEntries(['pdf','office','text'].map(k=>[k,summary(rows.filter(r=>r.kind===k))]))},rows};
  fs.writeFileSync(output,JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify({...result,rows:undefined}));
 }finally{instantEncoder.close();}
}else if(phase==='verify'){
 const a=load('final-baseline-heldout.json'),b=load('final-candidate-heldout.json');
 if(b.implementationHash!==implementation())throw new Error('Implementation changed');
 for(const r of [a,b])if(r.casesHash!==hash(root+'/cases-final-frozen.json')||r.corpusHash!==hash(corpusRoot+'/corpus.json')||r.selectionHash!==hash(root+'/selection-final-frozen.json'))throw new Error('Frozen inputs changed');
 if(a.summary.all.n!==24||b.summary.all.n!==24||[1,3,20].some(k=>b.summary.all['top'+k]<a.summary.all['top'+k])||b.summary.all.medianMs>a.summary.all.medianMs*.8||b.totalPeakUpperMiB>a.totalPeakUpperMiB)throw new Error('Quality, latency or RAM acceptance failed');
 if(JSON.stringify(a.rows.map((r:any)=>r.paths))!==JSON.stringify(b.rows.map((r:any)=>r.paths)))throw new Error('Ranking-preserving optimization changed results');
 for(const [split,minimum] of [['regression40',28],['regression60',57]] as const){const r=load('final-candidate-'+split+'.json');if(r.implementationHash!==implementation()||r.summary.all.top1<minimum||r.summary.all.top20!==r.summary.all.n)throw new Error('Known regression failed');}
 const old40=load('baseline-heldout.json'),new40=load('final-candidate-regressionNew40.json');
 if(new40.implementationHash!==implementation()||new40.totalPeakUpperMiB>old40.totalPeakUpperMiB||new40.summary.all.medianMs>old40.summary.all.medianMs*.8||JSON.stringify(old40.rows.map((r:any)=>r.paths))!==JSON.stringify(new40.rows.map((r:any)=>r.paths)))throw new Error('First 40-task resource/ranking regression failed');
 const checks=load('checks.json');if(checks.hash!==implementation()||checks.result!=='pass'||checks.fixtureHash!==hash(path.resolve('tests/fixtures/instantfind/worker-cache.py')))throw new Error('Worker check receipts changed');
 if(load('final-model-equivalence.json').some((r:any)=>r.maxAbsoluteDifference!==0))throw new Error('Model vectors changed');
 const smoke=load('installed-smoke.json');if(!smoke.health.ok||smoke.results.length!==2||smoke.results[0].runtime.pid!==smoke.results[1].runtime.pid)throw new Error('Installed acceptance missing');
 const installed='/Users/master/Applications/Find Everything.app/Contents';
 if(hash(installed+'/Helpers/fe')!==hash(path.resolve('app/Find Everything.app/Contents/Helpers/fe'))||hash(installed+'/Resources/instantfind/worker.py')!==hash(path.resolve('runtime/instantfind/worker.py')))throw new Error('Installed app was replaced');
 console.log(JSON.stringify({passed:true,old:a.summary.all,new:b.summary.all,oldPeakMiB:a.totalPeakUpperMiB,newPeakMiB:b.totalPeakUpperMiB}));
}else throw new Error('Use validate|evaluate|verify');
