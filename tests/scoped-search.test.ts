import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,utimesSync,writeFileSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('folder search completes missing metadata before ordering, filtering, counting and paging',{timeout:30000},()=>{
  const tmp=realpathSync(mkdtempSync(path.join(tmpdir(),'fe-folder-')));
  const root=path.join(tmp,'docs'),folder=path.join(root,'Fonts'),other=folder+'More';
  const env={...process.env,FE_DATA_DIR:path.join(tmp,'db'),FE_CONFIG_DIR:path.join(tmp,'config'),FE_LEARNING_FILE:path.join(tmp,'learn.json')};
  const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,['src/cli.ts',...args,'--json'],{env,encoding:'utf8',timeout:12000}));
  const query=(q:string,...args:string[])=>run('search','in:'+folder+'/ ext:ttf match:names '+q,'--index','demo','--snapshot',...args);
  try {
    mkdirSync(folder,{recursive:true});mkdirSync(other);
    const a=path.join(folder,'Alpha.ttf'),b=path.join(folder,'Beta.ttf'),c=path.join(folder,'Charlie.ttf');
    for(const name of [a,b,c,path.join(other,'Else.ttf'),path.join(folder,'Ignore.md')])writeFileSync(name,'12');
    writeFileSync(b,Buffer.alloc(1048577));writeFileSync(c,Buffer.alloc(1048578));
    const old=Date.now()/1000-9*86400;utimesSync(b,old,old);
    run('index',root,'--name','demo');run('prepare','--index','demo');
    assert.deepEqual(query('Alpha sort:name').paths,[a]);
    assert.deepEqual(query('dm:>7d sort:old').paths,[b]);
    const big=query('size:>1m sort:big','--limit','1');
    assert.deepEqual(big.paths,[c]);assert.equal(big.coverage.matched,2);
    assert.equal(big.coverage.metadataUnknown,0);
    const second=query('size:>1m sort:big','--limit','1','--offset','1');
    assert.deepEqual(second.paths,[b]);assert.equal(second.snapshotId,big.snapshotId);
    writeFileSync(c,'tiny');
    const changed=query('size:>1m sort:big');
    assert.notEqual(changed.snapshotId,big.snapshotId);assert.deepEqual(changed.paths,[b]);
    unlinkSync(b);
    const missing=query('size:>1m sort:big');
    assert.deepEqual(missing.paths,[]);assert.equal(missing.coverage.metadataUnknown,1);assert.equal(missing.complete,false);
  } finally {rmSync(tmp,{recursive:true,force:true});}
});
