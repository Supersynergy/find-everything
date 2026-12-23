import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';

// A rescan publishes a new path snapshot before its lookup is ready. Large scopes
// answer from the previous finished lookup (marked stale, incomplete) instead of
// reading the whole snapshot file; small scopes keep the exact streaming answer.
const run=(env:NodeJS.ProcessEnv,args:string[])=>JSON.parse(execFileSync(process.execPath,[path.resolve('src/cli.ts'),...args],{env,stdio:['ignore','pipe','pipe']}).toString());

test('a republished snapshot is searched through the previous lookup',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-previous-'))),data=path.join(dir,'data'),root=path.join(dir,'files');
  fs.mkdirSync(root);
  try{
    for(const name of ['spot-report.pdf','spotlight.txt','other.md'])fs.writeFileSync(path.join(root,name),'x');
    const base={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config')};
    execFileSync(process.execPath,[path.resolve('src/cli.ts'),'index',root,'--name','demo','--exhaustive'],{env:base,stdio:'pipe'});
    execFileSync(process.execPath,[path.resolve('src/cli.ts'),'prepare','--index','demo'],{env:base,stdio:'pipe'});
    // The rescan adds a file; its lookup is not prepared yet.
    const added=path.join(root,'spot-new.pdf');fs.writeFileSync(added,'x');
    fs.appendFileSync(path.join(data,'index-demo.txt'),added+'\n');
    const previous=run({...base,FE_LOOKUP_FALLBACK_MIN_BYTES:'0'},['search','spot','--index','demo','--json','--snapshot']);
    assert.equal(previous.engine,'sqlite-trigram');
    assert.ok(previous.previous?.builtAt,'the previous lookup is reported');
    assert.equal(previous.stale,true);
    assert.equal(previous.complete,false);
    assert.ok(previous.warnings.some((w:string)=>/Showing the lookup from .*new snapshot is being prepared/.test(w)));
    assert.ok(previous.paths.includes(path.join(root,'spot-report.pdf')));
    assert.ok(!previous.paths.includes(added),'rows of the new snapshot are not in the old lookup');
    assert.ok(!previous.paths.some((p:string)=>p.endsWith('other.md')));
    // Small scopes stream the current snapshot exactly.
    const exact=run(base,['search','spot','--index','demo','--json','--snapshot']);
    assert.equal(exact.previous,undefined);
    assert.ok(exact.paths.includes(added));
    const stage=run(base,['prepare','--index','demo','--rows','1']);
    assert.equal(stage.ready,false);
    const bounded=run({...base,FE_LOOKUP_FALLBACK_MIN_BYTES:'0'},['search','spot type:doc','--index','demo','--json','--snapshot']);
    assert.ok(bounded.previous && !bounded.complete && bounded.nextOffset===null);
    assert.deepEqual(bounded.paths,previous.paths);
    assert.ok(bounded.warnings.some((w:string)=>w.includes('bounded page')));
    // Once the new lookup is ready, the previous one is no longer used.
    execFileSync(process.execPath,[path.resolve('src/cli.ts'),'prepare','--index','demo'],{env:base,stdio:'pipe'});
    const current=run({...base,FE_LOOKUP_FALLBACK_MIN_BYTES:'0'},['search','spot','--index','demo','--json','--snapshot']);
    assert.equal(current.previous,undefined);
    assert.ok(current.paths.includes(added));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);
