import {test} from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {Database} from 'bun:sqlite';
import {once} from 'node:events';
import {socketRequest} from '../src/socket';
import {dmCutoff,parseQuery} from '../src/engine';

const cli=path.resolve('src/cli.ts');
const invoke=(env:NodeJS.ProcessEnv,args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--json'],{env,stdio:['ignore','pipe','pipe'],encoding:'utf8'}));
const failure=(env:NodeJS.ProcessEnv,args:string[],message:RegExp)=>{
  const r=spawnSync(process.execPath,[cli,...args,'--json'],{env,encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,message);
};

test('dc has its own calendar/window constraint without changing dm',()=>{
  const q=parseQuery('invoice dc:today dm:7d ext:pdf size:>10k');
  assert.equal(q.dcFilter?.since,new Date().setHours(0,0,0,0));assert.equal(q.dmFilter?.days,7);
  assert.equal(dmCutoff(parseQuery('dc:4h').dcFilter!,100000000),85600000);
  assert.equal(parseQuery('dc:7d').dcFilter?.days,7);
  for(const invalid of ['dc:bogus','dc:','dc:4.2h','dc:'+('9'.repeat(400))+'d'])assert.throws(()=>parseQuery(invalid),/created-date/);
  assert.deepEqual(parseQuery('"dc:today"').fuzzy,["'dc:today"]);
});

test('optional creation property resumes, preserves unknowns and uses native APFS birthtime',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-created-'))),root=path.join(dir,'files'),data=path.join(dir,'data');fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config'),FE_LOOKUP_FALLBACK_MIN_BYTES:'0'};
  const dbPath=path.join(data,'search-demo.sqlite');
  const run=(...args:string[])=>invoke(env,args);
  const search=(q:string,...args:string[])=>run('search',q,'--index','demo','--snapshot',...args);
  const dateError=(q:string,pattern:RegExp)=>failure(env,['search',q,'--index','demo','--snapshot'],pattern);
  const props=(...args:string[])=>run('properties','--created','--index','demo',...args);
  const stamp=()=>{const s=fs.statSync(dbPath);return [s.mtimeMs,s.size,fs.readFileSync(dbPath).toString('base64')];};
  try {
    const old=path.join(root,'a-old-invoice.pdf'),fresh=path.join(root,'b-new-invoice.pdf'),other=path.join(root,'c-new-invoice.pdf'),gone=path.join(root,'z-missing-invoice.pdf');
    for(const file of [old,fresh,other,gone])fs.writeFileSync(file,'test pdf fixture');
    if(process.platform==='darwin'){
      const tool=execFileSync('xcrun',['-f','SetFile'],{encoding:'utf8'}).trim();
      execFileSync(tool,['-d','01/02/2020 03:04:05',old]);
      const osBirth=Number(execFileSync('/usr/bin/stat',['-f','%B',old],{encoding:'utf8'}))*1000;
      const probe=`import{readCreatedMs}from ${JSON.stringify(path.resolve('src/creation-time.ts'))};console.log(readCreatedMs(process.argv[1]));`;
      assert.equal(Number(execFileSync(process.execPath,['-e',probe,old],{encoding:'utf8'})),osBirth);
      assert.notEqual(osBirth,Math.trunc(fs.statSync(old).ctimeMs/1000)*1000);
    }
    run('index',root,'--name','demo','--exhaustive');
    fs.unlinkSync(gone);
    const legacy=stamp();
    assert.equal(search('invoice').paths.length,4);
    dateError('dc:today',/properties --created --index demo/);
    assert.deepEqual(stamp(),legacy,'Old readers and failed dc: queries must not extend the index');
    for(const q of ['content:"invoice" dc:7d','meaning:"invoice" dc:7d','sound:"invoice" dc:7d','duration:>1 dc:7d','invoice match:contents dc:7d'])dateError(q,/dc:.*filename/i);
    if(process.platform!=='darwin'){
      failure(env,['properties','--created','--index','demo'],/macOS/);assert.deepEqual(stamp(),legacy);return;
    }
    const first=props('--max-files','1');assert.equal(first.inspected,1);assert.equal(first.pending,true);
    const partial=search('dc:7d invoice');assert.equal(partial.complete,false);assert.ok(partial.coverage.createdUnchecked>0);
    const resumed=props('--max-files','10');assert.equal(resumed.pending,false);assert.equal(resumed.inspected,3);
    const done=stamp(),noop=props();assert.equal(noop.inspected,0);assert.equal(noop.pending,false);assert.deepEqual(stamp(),done);
    run('properties','--index','demo');
    const q='dc:7d dm:4h ext:pdf size:>4b invoice sort:name';
    const exact=search(q);assert.deepEqual(exact.paths,[fresh,other]);assert.equal(exact.coverage.matched,2);
    assert.equal(exact.coverage.createdUnknown,1);assert.equal(exact.coverage.createdUnchecked,0);
    assert.equal(search('invoice dc:>7d').paths[0],old);
    assert.deepEqual(search('invoice dc:4h').paths,[fresh,other]);
    assert.ok(search('invoice dc:today').paths.every((p:string)=>p!==old&&p!==gone));
    const firstPage=search(q,'--limit','1'),secondPage=search(q,'--limit','1','--offset','1');
    assert.deepEqual(firstPage.paths,[fresh]);assert.deepEqual(secondPage.paths,[other]);assert.equal(firstPage.snapshotId,secondPage.snapshotId);
    assert.equal(firstPage.nextOffset,1);assert.equal(secondPage.nextOffset,null);
    const read=new Database(dbPath,{readonly:true});
    try{assert.deepEqual(read.query('SELECT name,createdMs FROM files WHERE createdMs=0').all(),[{name:path.basename(gone),createdMs:0}]);}finally{read.close();}
    assert.equal(run('explain',q,'--index','demo').properties.created.days,7);
    run('compact','--index','demo');assert.deepEqual(search(q).paths,[fresh,other]);
    run('combine','--name','combined','--sources','demo');assert.deepEqual(run('search',q,'--index','combined','--snapshot').paths,[fresh,other]);
    // A deleted last row can leave the donor's cursor ahead of its highest rowid.
    const donor=new Database(dbPath,{create:false});
    try{donor.transaction(()=>{
      donor.exec('DELETE FROM files WHERE id=(SELECT max(id) FROM files)');
      donor.exec("UPDATE meta SET value=CAST(value AS INTEGER)-1 WHERE key='indexedRows'");
      donor.exec("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key IN ('namesRevision','propertiesRevision')");
    })();}finally{donor.close();}
    const extraRoot=path.join(dir,'extra'),extra=path.join(extraRoot,'imported.pdf');fs.mkdirSync(extraRoot);fs.writeFileSync(extra,'imported');
    run('index',extraRoot,'--name','extra');
    run('combine','--name','merged','--sources','demo,extra');
    const imported=()=>run('search','name:imported dc:7d','--index','merged','--snapshot');
    assert.equal(imported().coverage.createdUnchecked,1);
    const mergeCheck=run('properties','--created','--index','merged');assert.equal(mergeCheck.inspected,1);assert.equal(mergeCheck.pending,false);
    assert.deepEqual(imported().paths,[extra]);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test.skipIf(process.platform!=='darwin')('creation checkpoints survive interruption and live changes invalidate date-filtered socket pages',async()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-dc-replay-'))),root=path.join(dir,'files'),data=path.join(dir,'data'),socket=path.join(dir,'s.sock');fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config'),FE_FAVORITES_FILE:path.join(dir,'pins'),FE_LEARNING_FILE:path.join(dir,'learn'),TZ:'UTC'};
  const run=(...args:string[])=>invoke(env,args),dbPath=path.join(data,'search-demo.sqlite');
  let child:ReturnType<typeof spawn>|undefined;
  const stop=async(signal:'SIGTERM'|'SIGKILL')=>{
    if(child&&child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill(signal);await exited;}
    child=undefined;
  };
  try{
    const initial=Array.from({length:257},(_,i)=>path.join(root,`record-${String(i).padStart(4,'0')}.pdf`));
    for(const file of initial)fs.writeFileSync(file,'fixture');
    run('index',root,'--name','demo','--exhaustive');
    const script=`import{indexProperties}from ${JSON.stringify(path.resolve('src/path-search.ts'))};
      globalThis.setImmediate=()=>{process.stdout.write('checkpoint\\n');return setInterval(()=>{},30000);};
      await indexProperties('demo',257,15,true);`;
    child=spawn(process.execPath,['--eval',script],{env,stdio:['ignore','pipe','pipe']});
    const checkpoint=(await once(child.stdout!,'data',{signal:AbortSignal.timeout(5000)}))[0].toString();assert.match(checkpoint,/checkpoint/);
    failure(env,['properties','--created','--index','demo'],/another process holds/i);
    await stop('SIGKILL');
    const resumed=run('properties','--created','--index','demo');assert.equal(resumed.inspected,129);assert.equal(resumed.pending,false);
    const old=initial[0],deleted=initial[1],newPath=path.join(root,'record-new.pdf');
    const dmBound=Math.floor(Date.now()/86400000)*86400000;
    const seeded=new Database(dbPath,{create:false});
    try{seeded.transaction(()=>{
      const put=seeded.query('UPDATE files SET createdMs=?,mtime=?,size=16,dir=0 WHERE name=?');
      put.run(dmBound,dmBound,path.basename(old));put.run(dmBound-1,dmBound+1,path.basename(deleted));
      seeded.exec("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='propertiesRevision'");
    })();}finally{seeded.close();}
    execFileSync(process.execPath,['--eval',`import{openLive}from ${JSON.stringify(path.resolve('src/delta.ts'))};openLive().close()`],{env});
    const q=(term:string)=>socketRequest(socket,'/v1/search?'+new URLSearchParams({index:'demo',q:term,limit:'300'}));
    child=spawn(process.execPath,[cli,'serve','--socket',socket],{env,stdio:'ignore'});
    const deadline=Date.now()+5000;
    while(!fs.existsSync(socket+'.json')){assert(Date.now()<deadline&&child.exitCode===null);await Bun.sleep(10);}
    const filter='dc:today dm:today ext:pdf name:record-000 sort:name';
    assert.deepEqual((await q(filter)).paths,[old],'Both date cutoffs include the boundary, not the older creation date');
    const cached=await q(filter);assert.equal(cached.cacheHit,true);
    assert.deepEqual((await q('dc:>0d dm:today ext:pdf name:record-000 sort:name')).paths,[old,deleted]);
    fs.writeFileSync(newPath,'new');fs.unlinkSync(deleted);fs.unlinkSync(old);fs.writeFileSync(old,'replacement');
    const setFile=execFileSync('xcrun',['-f','SetFile'],{encoding:'utf8'}).trim();execFileSync(setFile,['-d','01/02/2020 03:04:05',old]);
    const journal=new Database(path.join(data,'live.sqlite'),{create:false});
    try{journal.transaction(()=>{
      const s=fs.statSync(path.join(data,'index-demo.txt'));
      journal.query("INSERT INTO scopes(name,stamp,revision) VALUES('demo',?,1)").run(`${s.mtimeMs}:${s.size}`);
      const put=journal.query("INSERT INTO changes(scope,path,present,tree,revision) VALUES('demo',?,?,0,1)");
      put.run(newPath,1);put.run(deleted,0);put.run(old,1);
      for(let i=0;i<75;i++)put.run(path.join(root,`zz-absent-${i}`),0);
    })();}finally{journal.close();}
    const preview=await socketRequest(socket,'/v1/search?'+new URLSearchParams({index:'demo',q:filter,limit:'300',phase:'preview'}));
    assert.equal(preview.lookupUnavailable,'catch-up');assert.equal(preview.provisional,true);
    assert.deepEqual(preview.paths,[]);assert.equal(preview.coverage.matched,null);
    const updated=await q(filter);assert.equal(updated.cacheHit,false);assert.deepEqual(updated.paths,[]);assert.notEqual(updated.snapshotId,cached.snapshotId);
    assert.deepEqual((await q('dc:4h name:record-new ext:pdf')).paths,[newPath]);
    assert.deepEqual((await q('dc:>7d name:record-000 ext:pdf')).paths,[old]);
    assert.deepEqual((await q('dc:4h name:record-0001 ext:pdf')).paths,[]);
  }finally{await stop('SIGTERM');fs.rmSync(dir,{recursive:true,force:true});}
},30000);
