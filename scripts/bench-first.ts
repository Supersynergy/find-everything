import {spawn,execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,statSync,existsSync,copyFileSync,readdirSync,renameSync,mkdtempSync,rmdirSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {Database} from 'bun:sqlite';
import {socketRequest} from '../src/socket';

const [mode,cliArg,dirArg,state]=process.argv.slice(2);
assert(['fixture','baseline','candidate'].includes(mode)&&cliArg&&dirArg,'Usage: bench-first.ts fixture|baseline|candidate CLI FIXTURE_DIR [state]');
const cli=path.resolve(cliArg),dir=path.resolve(dirArg),data=path.join(dir,'data'),root=path.join(dir,'empty');
const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config'),FE_FAVORITES_FILE:path.join(dir,'pins.json'),FE_LEARNING_FILE:path.join(dir,'learning.json'),FE_LOOKUP_FALLBACK_MIN_BYTES:String(16*1024**2)};
const snap=(index:string)=>path.join(data,`index-${index}.txt`);
const lookup=(index:string)=>path.join(data,`search-${index}.sqlite`);
const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...args,'--json'],{env,encoding:'utf8',timeout:120000}));
const rows=900000,allIndexes=['current','previous','building','missing'];
assert(!state||mode==='candidate'&&allIndexes.includes(state),'Only a candidate trace can be repeated for one state');
const indexes=state?[state]:allIndexes,runName=state?`${mode}-${state}`:mode;
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
if(mode==='fixture'){
  mkdirSync(dir);mkdirSync(root);
  const paths=Array.from({length:rows},(_,i)=>`${root}/project-${i%499}/archive${i%31}/d-${String(i).padStart(7,'0')}-${i%37===0?'invoice':'notes'}.${i%4===0?'pdf':'txt'}`).join('\n')+'\n';
  for(const index of indexes){run('index',root,'--name',index,'--exhaustive');writeFileSync(snap(index),paths);}
  for(const index of ['building','missing'])if(existsSync(lookup(index)))renameSync(lookup(index),path.join(dir,index+'-empty.sqlite'));
  assert.equal(run('prepare','--index','current','--seconds','90').ready,true);
  const db=new Database(lookup('current'),{create:false});
  const now=Math.floor(Date.now()/60000)*60000;
  db.transaction(()=>{
    db.query('UPDATE files SET size=CASE WHEN id%413=1 THEN 20000000 ELSE 1024 END,mtime=?-((id%17)*86400000),dir=0').run(now);
    db.query("UPDATE meta SET value='1' WHERE key='propertiesRevision'").run();
  })();
  const plans=Object.fromEntries(Object.entries({byType:"SELECT f.id FROM files f WHERE f.size>? ORDER BY substr(f.nameKey,-3) LIMIT 300",byId:"SELECT f.id FROM files f WHERE f.id>? AND f.id<=? AND f.size>? ORDER BY f.id LIMIT 300"}).map(([key,sql])=>[key,db.query('EXPLAIN QUERY PLAN '+sql).all(...(key==='byId'?[0,4096,10000000]:[10000000]))]));
  db.close();
  copyFileSync(lookup('current'),lookup('previous'));
  for(const index of ['previous','building'])assert.equal(run('prepare','--index',index,'--rows','40000','--seconds','30').ready,false);
  writeFileSync(path.join(dir,'fixture.json'),JSON.stringify({rows,sha256:digest(paths),sourceBytes:Buffer.byteLength(paths),largeThreshold:Number(env.FE_LOOKUP_FALLBACK_MIN_BYTES),createdAt:new Date(now).toISOString(),plans},null,2));
  console.log('Fixture ready');
  process.exit(0);
}
const fixture=JSON.parse(readFileSync(path.join(dir,'fixture.json'),'utf8'));
assert.equal(digest(readFileSync(snap('current'))),fixture.sha256);
const queries=[...['d','a','n','r','x','t','v','i'].map(q=>q+' sort:type'),...Array.from({length:8},(_,i)=>`invoice in:archive${i} ext:pdf dm:7d sort:name`),...Array.from({length:8},(_,i)=>`ext:pdf size:>${10+i}m sort:type`),...Array.from({length:8},(_,i)=>`ext:txt size:>${950+i}b sort:type`),...Array.from({length:8},(_,i)=>`absent-canary-${i} sort:name`)];
const exactQueries=[queries[1],queries[9],queries[17],queries[25],queries[33]];
const stamps=()=>Object.fromEntries(readdirSync(data).filter(f=>/^(index-|search-(current|previous|building|missing)\.sqlite)/.test(f)&&!/-shm$/.test(f)).sort().map(f=>{const s=statSync(path.join(data,f));return[f,[s.size,s.mtimeMs]];}));
const before=stamps(),samples:Array<Record<string,any>>=[],resources:Array<Record<string,any>>=[];
const reference=mode==='candidate'?JSON.parse(readFileSync(path.join(dir,'baseline.json'),'utf8')):null;
const equivalence=(r:any)=>digest(JSON.stringify([r.engine,r.paths,r.properties,r.coverage,r.offset,r.nextOffset,r.complete,!!r.previous,!!r.partial]));
const distribution=(xs:number[])=>{xs.sort((a,b)=>a-b);return {n:xs.length,min:xs[0],p50:xs[Math.ceil(xs.length*.5)-1],...(xs.length>=30?{p95:xs[Math.ceil(xs.length*.95)-1]}:{}),max:xs.at(-1)};};
for(const index of indexes){
  const shortDir=mkdtempSync(path.join(tmpdir(),'fe-first-'));
  const socket=path.join(shortDir,'api.sock');
  let log='';
  const child=spawn(cli,['serve','--socket',socket],{env,stdio:['ignore','ignore','pipe']});
  child.stderr!.on('data',d=>log=(log+d).slice(-2000));
  const deadline=Date.now()+5000,exited=once(child,'exit');
  try{
    while(!existsSync(socket+'.json')){assert(child.exitCode===null&&Date.now()<deadline,log||'Service startup timeout');await new Promise(r=>setTimeout(r,10));}
    const get=async(query:string,preview:boolean,offset=0)=>{
      const start=performance.now();
      let r:any;
      try {r=await socketRequest(socket,'/v1/search?'+new URLSearchParams({q:query,index,limit:'300',offset:String(offset),...(preview?{phase:'preview'}:{})}));}
      catch(error){
        const message=String(error);
        if(index!=='missing'||!/timed out|exceeded.*seconds/i.test(message)||mode==='candidate'&&preview)throw error;
        const prior=reference?.samples.find((s:any)=>s.index===index&&s.query===query&&!s.preview&&s.offset===offset);
        if(mode==='candidate'&&!preview)assert(prior?.error,message);
        samples.push({index,query,preview,offset,ms:performance.now()-start,error:message});return;
      }
      const sample={index,query,preview,offset,ms:performance.now()-start,engineMs:r.elapsedMs,engine:r.engine,complete:r.complete,matched:r.coverage.matched,returned:r.paths.length,signature:equivalence(r)};
      samples.push(sample);
      if(!preview&&reference)assert.equal(sample.signature,reference.samples.find((s:any)=>s.index===index&&s.query===query&&!s.preview&&s.offset===offset)?.signature,`${index}: ${query} offset ${offset}`);
      if(preview&&index==='current'){
        assert.equal(r.engine,'sqlite-trigram');assert.equal(new Set(r.paths).size,r.paths.length);
        if(query.startsWith('absent-canary'))assert.deepEqual(r.paths,[]);
        if(query.startsWith('ext:pdf'))assert(r.paths.every((p:string)=>p.endsWith('.pdf')));
      }
      return r;
    };
    // A fresh service/reader does not imply a cold OS cache.
    for(const query of index==='missing'?exactQueries.slice(1,4):index==='building'?exactQueries:queries)await get(query,true);
    for(const query of index==='missing'?exactQueries.slice(-1):exactQueries){
      const result=await get(query,false);
      if(index==='current'&&query===queries[9]&&result?.nextOffset!=null)await get(query,false,result.nextOffset);
    }
    const ps=(args:string[])=>execFileSync('ps',args,{encoding:'utf8'}).trim();
    const children=ps(['-Ao','pid=,ppid=']).split('\n').map(s=>s.trim().split(/\s+/)).filter(([,p])=>p===String(child.pid)).map(([pid])=>pid);
    resources.push({index,processes:ps(['-o','pid=,rss=,time=','-p',[child.pid,...children].join(',')])});
  }finally{if(child.exitCode===null)child.kill('SIGTERM');await exited;rmdirSync(shortDir);}
  writeFileSync(path.join(dir,runName+'-trace.json'),JSON.stringify({samples,resources},null,2));
  console.log(index+' measured');
}
assert.deepEqual(stamps(),before,'Search must not modify lookup or path snapshots');
const summary=Object.fromEntries(indexes.map(index=>{const subset=samples.filter(s=>s.index===index);return [index,{firstMs:subset[0].ms,preview:distribution(subset.filter(s=>s.preview).map(s=>s.ms)),exact:distribution(subset.filter(s=>!s.preview).map(s=>s.ms))}];}));
writeFileSync(path.join(dir,runName+'.json'),JSON.stringify({fixture,summary,samples,resources,cliSha256:digest(readFileSync(cli)),sourceFiles:before,limits:['OS file cache uncontrolled','RSS/CPU at end of each trace','physical writes unmeasured; snapshot and accelerator stamps compared','synthetic paths and metadata, not personal data']},null,2));
console.log(JSON.stringify({summary,resources},null,2));
