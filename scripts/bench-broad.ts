import {mkdtempSync,readFileSync,writeFileSync,statSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

const [baseline,candidate,output,fixtureDir,index='current']=process.argv.slice(2);
if(!baseline||!candidate||!output||!fixtureDir)throw new Error('Usage: bench-broad.ts baseline-cli|@reference.json candidate-cli output fixture-dir [index]');
const fixture=path.resolve(fixtureDir),data=path.join(fixture,'data');
const marker=JSON.parse(readFileSync(path.join(fixture,'fixture.json'),'utf8'));
assert(Number.isSafeInteger(marker.rows)&&/^[a-f0-9]{64}$/.test(marker.sha256),'Use an isolated fixture from bench-first.ts');
const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(fixture,'config'),FE_FAVORITES_FILE:path.join(fixture,'pins.json'),FE_LEARNING_FILE:path.join(fixture,'learning.json')};
const dir=mkdtempSync(path.join(tmpdir(),'fe-broad-'));
const queries=['d omit:system;generated sort:name','d omit:system;generated sort:big','sort:big','do omit:system;generated sort:name','ext:ts omit:system;generated sort:name','a sort:name'];
const files=[`index-${index}.txt`,`search-${index}.sqlite`].map(p=>path.join(data,p));
const stamps=()=>files.map(p=>{const s=statSync(p);return [s.mtimeMs,s.size]});
const hash=(value:any)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex');
const reference=baseline.startsWith('@')?JSON.parse(readFileSync(baseline.slice(1),'utf8')):null;
if(reference){assert.equal(reference.passed,true);assert.equal(reference.index,index);assert.deepEqual(reference.queries,queries);assert.equal(reference.indexFilesChanged,false);}
const before=stamps(),samples:any[]=reference?reference.samples.filter((s:any)=>s.variant==='baseline'):[],resources:any[]=reference?reference.resources.filter((r:any)=>r.variant==='baseline'):[];
let service:ReturnType<typeof spawn>|undefined;
try {
 for(const [variant,cli] of [...(reference?[]:[['baseline',baseline]]),['candidate',candidate]]){
  const socket=path.join(dir,'search.sock');let log='';
  service=spawn(cli,['serve','--socket',socket],{env,stdio:['ignore','ignore','pipe']});service.stderr!.on('data',d=>log+=d);
  for(let i=0;i<500&&!log.includes('\n');i++){if(service.exitCode!==null)throw new Error(log);await new Promise(r=>setTimeout(r,10));}
  assert(log.includes('\n'));
  const {token}=JSON.parse(readFileSync(socket+'.json','utf8'));
  const call=(query:string,offset=0)=>new Promise<any>((resolve,reject)=>{
   const req=http.get({socketPath:socket,path:'/v1/search?'+new URLSearchParams({q:query,index,limit:'1000',offset:String(offset)}),headers:{Host:'localhost',Authorization:'Bearer '+token},timeout:45000},res=>{
    let body='';res.setEncoding('utf8');res.on('data',d=>{body+=d;if(body.length>4*1024**2)req.destroy(new Error('Response limit'));});res.on('error',reject);res.on('end',()=>{try{const data=JSON.parse(body);assert.equal(res.statusCode,200,data.error);resolve(data)}catch(e){reject(e)}});
   });req.on('timeout',()=>req.destroy(new Error('45 second benchmark deadline')));req.on('error',reject);
  });
  for(const query of queries){
   const round=0,start=performance.now(),r=await call(query);
   assert.equal(r.engine,'sqlite-trigram',r.warnings?.join(';'));
   const signature=hash([r.paths,r.properties,r.coverage,r.nextOffset,r.complete]);
   if(variant==='candidate')assert.equal(signature,samples.find(s=>s.variant==='baseline'&&s.query===query&&s.round===round)?.signature,query);
   const sample={variant,query,round,wallMs:performance.now()-start,engineMs:r.elapsedMs,matched:r.coverage.matched,cacheHit:r.cacheHit,signature};samples.push(sample);console.log(JSON.stringify(sample));
  }
  const second=await call(queries[0],1000),pageSignature=hash([second.paths,second.properties,second.coverage,second.offset,second.nextOffset,second.complete]);
  assert.equal(second.offset,1000);assert.equal(second.nextOffset,2000);
  if(variant==='candidate')assert.equal(pageSignature,samples.find(s=>s.variant==='baseline'&&s.offset===1000)?.signature);
  samples.push({variant,query:queries[0],offset:1000,engineMs:second.elapsedMs,signature:pageSignature});
  resources.push({variant,rssKiB:Number(execFileSync('ps',['-o','rss=','-p',String(service.pid)],{encoding:'utf8'}).trim()),cliSha256:digest(cli),cpu:execFileSync('ps',['-o','time=','-p',String(service.pid)],{encoding:'utf8'}).trim()});
  const done=once(service,'exit');service.kill('SIGTERM');await done;service=undefined;
 }
 assert.deepEqual(stamps(),before,'Search must not modify the stored path snapshot or accelerator');
 writeFileSync(output,JSON.stringify({passed:true,index,queries,samples,resources,sourceFiles:before,reference:reference?{file:baseline.slice(1),sha256:digest(baseline.slice(1))}:null,indexFilesChanged:false,limits:{cold:'Fresh service, OS cache uncontrolled',physicalWriteBytes:'unmeasured',swapDelta:'unmeasured',windowsComparison:false}},null,2));
}catch(e){writeFileSync(output,JSON.stringify({passed:false,error:String(e),samples,resources},null,2));throw e;}
finally{if(service){const done=once(service,'exit');service.kill('SIGTERM');await done;}rmSync(dir,{recursive:true,force:true});}
