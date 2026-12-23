import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';

// While a large scope's lookup is still being prepared, searches answer from the rows
// it already holds (verified by the regular matcher) instead of reading the whole file.
const cli=path.resolve('src/cli.ts');
const run=(env:NodeJS.ProcessEnv,args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']}).toString());

test('a partly prepared lookup answers searches with verified, partial results',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-building-'))),data=path.join(dir,'data'),root=path.join(dir,'files');
  fs.mkdirSync(root);
  try{
    const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config')};
    fs.mkdirSync(path.join(root,'early'));fs.mkdirSync(path.join(root,'late'));
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    // Rewrite the snapshot in a known order: 3000 early rows, then late ones.
    const lines=[path.join(root,'early')+'/',...Array.from({length:3000},(_,i)=>path.join(root,'early',`spot-${i}.txt`)),path.join(root,'early','ab.md'),
      path.join(root,'late')+'/',...Array.from({length:2000},(_,i)=>path.join(root,'late',`spot-late-${i}.txt`)),path.join(root,'late','spotlight.pdf')];
    fs.rmSync(path.join(data,'search-demo.sqlite'),{force:true});
    fs.writeFileSync(path.join(data,'index-demo.txt'),lines.join('\n')+'\n');
    const partial=run(env,['prepare','--index','demo','--rows','3100','--seconds','20','--json']);
    assert.equal(partial.ready,false);
    const status=run(env,['prepare','--status','--index','demo','--json']);
    assert.equal(status.ready,false);
    assert.ok(status.preparing.rows>=3001&&status.preparing.rows<lines.length,'rows so far are reported');
    assert.equal(status.preparing.current,true);
    assert.equal(status.preparing.active,false);
    assert.ok(status.preparing.bytesRead>0&&status.preparing.bytesRead<status.preparing.totalBytes);
    const indexes=run(env,['indexes','--json']).find((i:any)=>i.name==='demo');
    assert.equal(indexes.preparing.rows,status.preparing.rows);

    const fast={...env,FE_LOOKUP_FALLBACK_MIN_BYTES:'0'};
    const started=performance.now();
    const hit=run(fast,['search','spot-12','--index','demo','--json','--snapshot','-n','5']);
    assert.ok(performance.now()-started<5000);
    assert.equal(hit.engine,'sqlite-building');
    assert.equal(hit.complete,false);
    assert.ok(hit.partial.rows>=3001);
    assert.ok(hit.warnings.some((w:string)=>/Partial results: .* searchable so far/.test(w)));
    assert.ok(hit.paths.length===5&&hit.paths.every((p:string)=>path.basename(p).includes('spot-12')));
    // Rows not prepared yet are missing, never wrong.
    const late=run(fast,['search','spotlight','--index','demo','--json','--snapshot']);
    assert.deepEqual(late.paths,[]);
    // Short words use the bounded row scan and the same verification.
    const short=run(fast,['search','ab','type:doc','--index','demo','--json','--snapshot']);
    assert.deepEqual(short.paths,[path.join(root,'early','ab.md')]);
    // Small scopes keep the exact streaming answer.
    const exact=run(env,['search','spotlight','--index','demo','--json','--snapshot']);
    assert.equal(exact.engine,'complete-stream');
    assert.deepEqual(exact.paths,[path.join(root,'late','spotlight.pdf')]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);
