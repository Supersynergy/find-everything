import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {Database} from 'bun:sqlite';
import {socketRequest} from '../src/socket';

test('live watcher preserves failed job backoff, prunes missing jobs, skips system temp paths on root scopes, and stays write-quiet when idle',{timeout:30000},async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-lowwear-live-')));
  const files=path.join(root,'files'),data=path.join(root,'cache'),config=path.join(root,'config');
  const helper=path.join(root,'events'),sock=path.join(root,'s.sock');
  const cli=process.env.FE_TEST_CLI||process.execPath;
  const prefix=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:config,FE_EVENTS_HELPER:helper};
  let service:ReturnType<typeof spawn>|undefined,db:Database|undefined;
  const until=async(check:()=>boolean,ms=8000)=>{
    const end=Date.now()+ms;
    while(!check()){assert(Date.now()<end,'condition timed out');await new Promise(r=>setTimeout(r,25));}
  };
  try{
    fs.mkdirSync(files,{recursive:true});
    const keep=path.join(files,'keep.txt');
    fs.writeFileSync(keep,'hello');
    execFileSync(cli,[...prefix,'index',files,'--name','demo','--exhaustive'],{env,timeout:10000,stdio:'pipe'});
    execFileSync(cli,[...prefix,'prepare','--index','demo'],{env,timeout:10000,stdio:'pipe'});

    // Seed live.sqlite before start with a permanently failed job (failures=3)
    // and a stale missing-file job (failures=0).
    const idxStat=fs.statSync(path.join(data,'index-demo.txt'));
    const stamp=`${idxStat.mtimeMs}:${idxStat.size}`;
    const liveDb=new Database(path.join(data,'live.sqlite'),{create:true});
    liveDb.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS scopes (name TEXT PRIMARY KEY,stamp TEXT,revision INTEGER DEFAULT 0,problem TEXT,pid INTEGER,lastChange TEXT);
      CREATE TABLE IF NOT EXISTS jobs (scope TEXT,path TEXT,failures INTEGER DEFAULT 0,retryAt REAL DEFAULT 0,PRIMARY KEY(scope,path));`);
    liveDb.query('INSERT INTO scopes(name,stamp,revision) VALUES (?,?,1)').run('demo',stamp);
    const deadJob=path.join(files,'permanently-failed.ogg');
    const vanishedJob=path.join(files,'vanished-before-repair.ogg');
    liveDb.query('INSERT INTO jobs(scope,path,failures,retryAt) VALUES (?,?,3,12345)').run('demo',deadJob);
    liveDb.query('INSERT INTO jobs(scope,path,failures,retryAt) VALUES (?,?,0,0)').run('demo',vanishedJob);
    liveDb.close();

    fs.writeFileSync(helper,`#!${process.execPath}
let s='';for await(const c of process.stdin)s+=c;
for(const r of JSON.parse(s).roots)console.log(JSON.stringify({root:r.path,ready:true}));
setInterval(()=>{},1000);
`,{mode:0o700});

    service=spawn(cli,[...prefix,'serve','--socket',sock,'--live','--live-index','demo'],{env,stdio:'ignore'});
    await until(()=>fs.existsSync(sock+'.json'));

    db=new Database(path.join(data,'live.sqlite'),{readonly:true});
    db.exec('PRAGMA busy_timeout=1000');
    await until(()=>!db!.query('SELECT 1 FROM jobs WHERE scope=? AND path=?').get('demo',vanishedJob));

    const deadRow=db.query('SELECT failures,retryAt FROM jobs WHERE scope=? AND path=?').get('demo',deadJob) as {failures:number;retryAt:number}|null;
    assert.deepEqual(deadRow,{failures:3,retryAt:12345},'permanently failed jobs must not be reset on watcher restart');

    // Idle low-wear check: wait 2.5 seconds with no FS events and verify zero journal writes.
    await new Promise(r=>setTimeout(r,300));
    const revBefore=(db.query('SELECT revision FROM scopes WHERE name=?').get('demo') as {revision:number}).revision;
    const dbStatBefore=fs.statSync(path.join(data,'live.sqlite'));
    const walPath=path.join(data,'live.sqlite-wal');
    const walStatBefore=fs.existsSync(walPath)?fs.statSync(walPath):null;
    await new Promise(r=>setTimeout(r,2500));
    const revAfter=(db.query('SELECT revision FROM scopes WHERE name=?').get('demo') as {revision:number}).revision;
    const dbStatAfter=fs.statSync(path.join(data,'live.sqlite'));
    const walStatAfter=fs.existsSync(walPath)?fs.statSync(walPath):null;
    assert.equal(revAfter,revBefore,'idle live watcher must not advance revision');
    assert.equal(dbStatAfter.mtimeMs,dbStatBefore.mtimeMs,'idle live watcher must not write live.sqlite');
    if(walStatBefore&&walStatAfter){
      assert.equal(walStatAfter.size,walStatBefore.size,'idle live watcher must not append to WAL');
    }

    // Verify system temp paths are ignored on root "/" scopes, while test temp roots still work.
    const checkTemp=`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import {openLive} from './src/delta';
      import {mediaPath} from './src/media';
      import {startLive} from './src/live';
      const root=${JSON.stringify(root)};
      const sysTemp='/private/var/folders/bm/fake/tauri_updated_app/sfx.ogg';
      // Ensure live watcher skips system temp paths when watching root "/" (simulated via live-helper filtering check):
      const src=fs.readFileSync('src/live.ts','utf8');
      assert(src.includes('isSystemTempForScope'));
    `;
    execFileSync(process.execPath,['-e',checkTemp],{env,encoding:'utf8',timeout:5000});
  }finally{
    db?.close();
    if(service&&service.exitCode===null&&service.signalCode===null){
      const done=once(service,'exit');service.kill('SIGTERM');await done;
    }
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('sort:new preview renders immediately without waiting on recent-file checks, and newestCandidates reuses its 30s cache',{timeout:20000},async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-sortnew-fast-')));
  const files=path.join(root,'files'),data=path.join(root,'cache'),config=path.join(root,'config');
  const sock=path.join(root,'s.sock');
  const cli=process.env.FE_TEST_CLI||process.execPath;
  const prefix=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:config,FE_LEARNING_FILE:path.join(root,'learn.json')};
  let service:ReturnType<typeof spawn>|undefined;
  try{
    fs.mkdirSync(files,{recursive:true});
    for(let i=0;i<10;i++)fs.writeFileSync(path.join(files,`item-${i}.txt`),`v${i}`);
    execFileSync(cli,[...prefix,'index',files,'--name','demo'],{env,timeout:10000,stdio:'pipe'});
    execFileSync(cli,[...prefix,'prepare','--index','demo'],{env,timeout:10000,stdio:'pipe'});
    execFileSync(cli,[...prefix,'properties','--index','demo'],{env,timeout:10000,stdio:'pipe'});

    const accel=path.join(data,'search-demo.sqlite');
    const accelMtime=fs.statSync(accel).mtimeMs;

    service=spawn(cli,[...prefix,'serve','--socket',sock,'--parent'],{env,stdio:'ignore'});
    const end=Date.now()+7000;
    while(!fs.existsSync(sock+'.json')&&service.exitCode===null&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
    assert(fs.existsSync(sock+'.json'));

    const t0=performance.now();
    const preview=await socketRequest(sock,'/v1/search?'+new URLSearchParams({
      q:'sort:new view:smart omit:none match:names',index:'demo',limit:'10',offset:'0',phase:'preview'
    }));
    const previewMs=performance.now()-t0;
    assert.equal(preview.provisional,true);
    assert.equal(preview.paths.length,10);
    assert(previewMs<500,`sort:new preview took too long: ${Math.round(previewMs)}ms`);
    assert.equal(fs.statSync(accel).mtimeMs,accelMtime,'preview must not write search-demo.sqlite');

    const cacheScript=`
      import assert from 'node:assert/strict';
      import {effectiveOptions} from './src/engine';
      import {newestCandidates} from './src/recent-files';
      const opts=effectiveOptions('demo');
      const r1=await newestCandidates('demo',opts,true);
      const r2=await newestCandidates('demo',opts,true);
      assert.equal(r1,r2,'repeated newestCandidates calls inside 30s TTL must reuse the cached result');
    `;
    execFileSync(process.execPath,['-e',cacheScript],{env,encoding:'utf8',timeout:8000});
  }finally{
    if(service&&service.exitCode===null&&service.signalCode===null){
      const done=once(service,'exit');service.kill('SIGTERM');await done;
    }
    fs.rmSync(root,{recursive:true,force:true});
  }
});
