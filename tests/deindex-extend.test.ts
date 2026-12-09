import {test} from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Database} from 'bun:sqlite';

const CLI=path.resolve('src/cli.ts');

function runCli(args:string[],env:NodeJS.ProcessEnv){
  return JSON.parse(execFileSync(process.execPath,[CLI,...args],{env,encoding:'utf8'}));
}

test('smart catch-up auto, extend, deindex, restore, and scope purge preserve integrity and real files',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-deindex-extend-')));
  const data=path.join(dir,'data'),config=path.join(dir,'config'),root=path.join(dir,'files');
  const keepDir=path.join(root,'keep'),dropDir=path.join(root,'noisy-cache','nested'),extDir=path.join(root,'added-later');
  fs.mkdirSync(keepDir,{recursive:true});
  fs.mkdirSync(dropDir,{recursive:true});
  const keepFile=path.join(keepDir,'report.pdf');
  const dropFile=path.join(dropDir,'noise.log');
  fs.writeFileSync(keepFile,'keep-body');
  fs.writeFileSync(dropFile,'noise-body');
  // Age initial files & folders by 3 days so auto catch-up has a clear multi-day gap to bridge.
  const threeDaysAgo=new Date(Date.now()-3*86400_000);
  for(const p of [keepFile,dropFile,dropDir,path.join(root,'noisy-cache'),keepDir,root]){
    fs.utimesSync(p,threeDaysAgo,threeDaysAgo);
  }
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:config};
  try{
    // 1. Initial index + prepared SQLite lookup with properties.
    execFileSync(process.execPath,[CLI,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[CLI,'properties','--index','demo'],{env,stdio:'pipe'});
    const dbFile=path.join(data,'search-demo.sqlite');
    assert(fs.existsSync(dbFile),'prepared lookup exists');

    // 2. De-index noisy-cache folder: immediately vanishes from SQLite, persists exclusion, real file untouched.
    const dropRoot=path.join(root,'noisy-cache');
    const deRes=runCli(['deindex',dropRoot,'--index','demo','--json'],env);
    assert(deRes.removedFiles>=2,`expected >=2 removed entries, got ${deRes.removedFiles}`);
    assert(deRes.excluded===true);
    assert(deRes.exclusions.includes(dropRoot));
    assert(fs.existsSync(dropFile),'de-indexing must NEVER delete real user files');

    // Verify FTS5 & SQLite integrity immediately after de-indexing.
    const db=new Database(dbFile);
    try{
      assert.equal(db.query('PRAGMA integrity_check').get().integrity_check,'ok');
      db.exec("INSERT INTO names_fts(names_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO directories_fts(directories_fts) VALUES('integrity-check')");
      const remainingDrop=db.query("SELECT count(*) AS n FROM files WHERE name='noise.log'").get().n;
      assert.equal(remainingDrop,0,'de-indexed file must be absent from search-demo.sqlite');
      const remainingKeep=db.query("SELECT count(*) AS n FROM files WHERE name='report.pdf'").get().n;
      assert.equal(remainingKeep,1,'other indexed files must remain untouched');
    }finally{db.close();}

    // Verify safety guard refuses root '/'.
    assert.throws(()=>execFileSync(process.execPath,[CLI,'deindex','/','--index','demo'],{env,stdio:'pipe'}));

    // 3. Create new files (including one inside the excluded folder, a symlink loop, and one in a normal folder).
    fs.mkdirSync(extDir,{recursive:true});
    const freshFile=path.join(keepDir,'fresh-today.md');
    const extraDropped=path.join(dropDir,'still-ignored.log');
    const loopA=path.join(keepDir,'loop-a'),loopB=path.join(keepDir,'loop-b');
    fs.writeFileSync(freshFile,'fresh');
    fs.writeFileSync(extraDropped,'should-stay-excluded');
    fs.symlinkSync(loopB,loopA);
    fs.symlinkSync(loopA,loopB);

    // 4. Smart catch-up auto: bridges the 3-day gap, syncs freshFile directly into search-demo.sqlite, and honors exclusion.
    const cuRes=runCli(['catch-up','auto','--index','demo','--json'],env);
    assert(cuRes.windowSeconds>=2*86400,`auto window should cover ~3d gap, got ${cuRes.windowSeconds}s`);
    assert(cuRes.recorded>=1);
    assert.equal(cuRes.synced,true);
    // Regression check: reading live.sqlite when WAL -shm/-wal are absent must never throw SQLITE_CANTOPEN ("unable to open database file").
    for(const suffix of ['-shm','-wal']){const f=path.join(data,'live.sqlite'+suffix);if(fs.existsSync(f))fs.rmSync(f,{force:true});}
    const statusAfterClose=runCli(['search','fresh-today.md','--index','demo','--json'],env);
    assert((statusAfterClose.paths||[]).some((p:string)=>p.endsWith('fresh-today.md')),'search must succeed even when WAL -shm is absent');
    const db2=new Database(dbFile,{readonly:true});
    try{
      const freshRow=db2.query("SELECT mtime,size FROM files WHERE name='fresh-today.md'").get();
      assert(freshRow&&freshRow.mtime>Date.now()-60_000,'catch-up must sync fresh file + mtime into search-demo.sqlite');
      assert.equal(db2.query("SELECT count(*) AS n FROM files WHERE name='still-ignored.log'").get().n,0,'excluded folder must stay excluded during catch-up');
    }finally{db2.close();}

    // 5. Smart extend on a single folder: adds new files + prunes deleted files without rebuilding rest of index.
    const extA=path.join(extDir,'alpha.txt'),extB=path.join(extDir,'beta.txt');
    fs.writeFileSync(extA,'a');fs.writeFileSync(extB,'b');
    const ex1=runCli(['extend',extDir,'--index','demo','--json'],env);
    assert(ex1.added>=2,`extend should add >=2 rows, got ${ex1.added}`);
    fs.unlinkSync(extB);
    const ex2=runCli(['extend',extDir,'--index','demo','--json'],env);
    assert.equal(ex2.removed,1,'extend must prune deleted file in target folder');
    const db3=new Database(dbFile,{readonly:true});
    try{
      assert.equal(db3.query("SELECT count(*) AS n FROM files WHERE name='alpha.txt'").get().n,1);
      assert.equal(db3.query("SELECT count(*) AS n FROM files WHERE name='beta.txt'").get().n,0);
      assert.equal(db3.query("SELECT count(*) AS n FROM files WHERE name='report.pdf'").get().n,1,'untouched sibling folder stays intact');
    }finally{db3.close();}

    // 6. Attempting to extend an excluded folder fails until restored; restoring + extending brings it back cleanly.
    assert.throws(()=>execFileSync(process.execPath,[CLI,'extend',dropRoot,'--index','demo'],{env,stdio:'pipe'}));
    const listBefore=runCli(['deindex','list','--index','demo','--json'],env);
    assert.deepEqual(listBefore.exclusions,[dropRoot]);
    const restRes=runCli(['deindex','restore',dropRoot,'--index','demo','--json'],env);
    assert.equal(restRes.removed,true);
    assert.deepEqual(restRes.exclusions,[]);
    const exRestore=runCli(['extend',dropRoot,'--index','demo','--json'],env);
    assert(exRestore.added>=2,'restored folder files come back via smart extend');

    // 7. Full scope de-index removes cache files & custom profile, frees bytes, and never deletes user files.
    const scopeRes=runCli(['deindex','scope','--index','demo','--json'],env);
    assert(scopeRes.removedFiles>=2);
    assert(scopeRes.freedBytes>0);
    assert.equal(scopeRes.profileRemoved,true);
    assert(!fs.existsSync(dbFile),'search-demo.sqlite removed');
    assert(fs.existsSync(keepFile)&&fs.existsSync(dropFile),'scope de-index must NEVER touch real user files');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60_000);
