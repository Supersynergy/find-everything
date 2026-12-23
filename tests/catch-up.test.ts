import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {Database} from 'bun:sqlite';

test('catch-up journals files created while the watcher missed events',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-catch-up-'))),data=path.join(dir,'data'),root=path.join(dir,'files');
  fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config')},cli=path.resolve('src/cli.ts');
  let journal:Database|undefined;
  try{
    const stale=path.join(root,'stale-before-window.txt');fs.writeFileSync(stale,'old');
    fs.utimesSync(stale,new Date(Date.now()-5*86400000),new Date(Date.now()-5*86400000));
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    execFileSync(process.execPath,['--eval',`import {openLive} from ${JSON.stringify(path.resolve('src/delta.ts'))};openLive().close();`],{env});
    journal=new Database(path.join(data,'live.sqlite'));
    const snapshot=fs.statSync(path.join(data,'index-demo.txt'));
    journal.query("INSERT INTO scopes(name,stamp,revision,pid) VALUES ('demo',?,7,?)").run(snapshot.mtimeMs+':'+snapshot.size,process.pid);
    const missed=path.join(root,'missed-by-watcher.txt'),nested=path.join(root,'deep','er','also-missed.md');
    fs.writeFileSync(missed,'new');fs.mkdirSync(path.dirname(nested),{recursive:true});fs.writeFileSync(nested,'new');
    const result=JSON.parse(execFileSync(process.execPath,[cli,'catch-up','1d','--index','demo'],{env,encoding:'utf8'}));
    assert.equal(result.index,'demo');assert(result.recorded>=3,'new files and their new folders are recorded');
    const rows=journal.query("SELECT path,present,tree,revision FROM changes WHERE scope='demo'").all() as any[];
    for(const p of [missed,nested])assert(rows.some(r=>r.path===p&&r.present===1&&r.tree===0&&r.revision===8),p);
    assert(!rows.some(r=>r.path===stale),'files outside the window are left alone');
    assert.equal(journal.query("SELECT revision FROM scopes WHERE name='demo'").get().revision,8);
    assert.throws(()=>execFileSync(process.execPath,[cli,'catch-up','banana','--index','demo'],{env,stdio:'pipe'}));
  }finally{journal?.close();fs.rmSync(dir,{recursive:true,force:true});}
},60000);

test('a time-bounded catch-up stops a slow folder listing and resumes it on the next run',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-catch-up-budget-'))),data=path.join(dir,'data'),root=path.join(dir,'files');
  fs.mkdirSync(root);fs.writeFileSync(path.join(root,'a.txt'),'a');
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config')},cli=path.resolve('src/cli.ts');
  const slowFd=path.join(dir,'slow-fd.sh');
  // Lists one path, then hangs like a huge folder walk; exec keeps one process so the kill reaches it.
  fs.writeFileSync(slowFd,`#!/bin/sh\nfor last; do :; done\nprintf '%s\\0' "$last/found-before-limit.txt"\nexec sleep 60\n`,{mode:0o755});
  try{
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    const t0=Date.now();
    const slow=JSON.parse(execFileSync(process.execPath,[cli,'catch-up','1d','--seconds','2','--index','demo'],{env:{...env,FE_FD:slowFd},encoding:'utf8'}));
    assert(Date.now()-t0<15000,'the budget stops the listing instead of waiting for the app time limit');
    assert.equal(slow.recorded,1);assert.deepEqual(slow.remainingRoots,[root]);
    const state=path.join(data,'catch-up-demo.json');
    assert(fs.existsSync(state),'unfinished folders are remembered');
    const resumed=JSON.parse(execFileSync(process.execPath,[cli,'catch-up','1d','--seconds','30','--index','demo'],{env,encoding:'utf8'}));
    assert.deepEqual(resumed.remainingRoots,[]);
    assert(!fs.existsSync(state),'a finished run forgets the resume state');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);

test('catch-up skips already-indexed unchanged files with zero journal writes',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-catch-up-lowwear-'))),data=path.join(dir,'data'),root=path.join(dir,'files');
  fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config')},cli=path.resolve('src/cli.ts');
  try{
    const f1=path.join(root,'unchanged-one.txt'),f2=path.join(root,'unchanged-two.txt');
    fs.writeFileSync(f1,'alpha');fs.writeFileSync(f2,'beta');
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[cli,'prepare','--index','demo'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[cli,'properties','--index','demo'],{env,stdio:'pipe'});

    const searchDb=path.join(data,'search-demo.sqlite');
    const searchMtime=fs.statSync(searchDb).mtimeMs;
    const noop=JSON.parse(execFileSync(process.execPath,[cli,'catch-up','1d','--index','demo','--json'],{env,encoding:'utf8'}));
    assert.equal(noop.recorded,0,'already-indexed unchanged files must not be journaled');
    assert(noop.skippedUnchanged>=2,'unchanged files should be skipped via cached property check');
    assert.equal(fs.existsSync(path.join(data,'live.sqlite')),false,'zero-change catch-up must not create live.sqlite');
    assert.equal(fs.statSync(searchDb).mtimeMs,searchMtime,'zero-change catch-up must not touch search-demo.sqlite');

    fs.writeFileSync(f2,'beta-modified-content');
    const f3=path.join(root,'brand-new.txt');
    fs.writeFileSync(f3,'gamma');
    const changed=JSON.parse(execFileSync(process.execPath,[cli,'catch-up','1d','--index','demo','--json'],{env,encoding:'utf8'}));
    assert(changed.recorded>=2,'edited and new files must still be recorded');
    assert(changed.skippedUnchanged>=1,'untouched file must still be skipped');
    assert.equal(changed.synced,true);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);
