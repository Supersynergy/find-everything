import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';

const cli=process.env.FE_TEST_CLI||process.execPath,prefix=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
test('space measures the entire scope at every display depth and never follows a symbolic link',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-space-'))),root=path.join(dir,'files');
  const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...prefix,...args,'--json'],{encoding:'utf8',timeout:15000}));
  try{
    const sub=path.join(root,'second'),nested=path.join(sub,'deep'),plain=path.join(root,'a.txt'),sparse=path.join(nested,'large.bin');
    fs.mkdirSync(nested,{recursive:true});fs.writeFileSync(plain,'payload');
    fs.linkSync(plain,path.join(sub,'hard.txt'));fs.writeFileSync(path.join(root,'.hidden'),'dot');
    fs.closeSync(fs.openSync(sparse,'w'));fs.truncateSync(sparse,20*1024*1024);
    const outside=path.join(dir,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'forbidden'),'not in root');
    fs.symlinkSync(outside,path.join(root,'escape'));
    const shallow=run('space','tree',root,'--depth','0'),deep=run('space','tree',root,'--depth','4');
    assert.equal(deep.complete,true);assert.equal(deep.tree.links,1);assert.equal(deep.tree.files,4);
    assert.equal(shallow.tree.allocatedBytes,deep.tree.allocatedBytes);
    assert.equal(shallow.tree.apparentBytes,deep.tree.apparentBytes);
    assert.equal(deep.tree.allocatedBytes,[root,sub,nested,plain,sparse,path.join(root,'.hidden'),path.join(root,'escape')].reduce((n,p)=>n+fs.lstatSync(p).blocks*512,0));
    const result=run('space','top',root,'--metric','apparent','--limit','1');
    assert.deepEqual(result.rows.map((e:any)=>e.path),[sparse]);assert(result.rows[0].apparentBytes>result.rows[0].allocatedBytes);
    const names=run('space','find',root,'--name','large','--ext','bin');assert.deepEqual(names.rows.map((e:any)=>e.path),[sparse]);
    assert.equal(run('space','find',root,'--name','forbidden').matched,0);
    assert.equal(run('space','tree',root,'--no-hidden').skips.hidden,1);
    const limited=run('space','tree',root,'--max-entries','2');assert.equal(limited.complete,false);assert.equal(limited.stopReason,'entry-limit');
    assert(run('space','volume',root).totalBytes>0);
    const buckets=run('space','extensions',root);
    assert(buckets.extensions.some((e:any)=>e.extension==='txt'&&e.files===2&&e.apparentBytes===7));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('duplicates verifies equal bytes with a content budget and ignores hard-link aliases',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-dupes-')));
  const run=(...a:string[])=>JSON.parse(execFileSync(cli,[...prefix,'space','duplicates',root,...a,'--json'],{encoding:'utf8',timeout:12000}));
  try{
    const a=path.join(root,'a'),b=path.join(root,'b'),c=path.join(root,'c');
    fs.writeFileSync(a,'DUPLICATE');fs.copyFileSync(a,b);fs.writeFileSync(c,'DIFFERENT');fs.linkSync(a,path.join(root,'link'));
    const report=run('--min-size','1B');assert.equal(report.complete,true);assert.equal(report.duplicates.length,1);
    assert.equal(report.duplicates[0].copies,2);assert.equal(report.duplicates[0].apparentDuplicateBytes,9);
    assert.equal(report.readBytes,27);
    const limited=run('--min-size','1B','--read-budget','10B');assert.equal(limited.complete,false);assert.equal(limited.duplicateReason,'read-budget');assert(limited.readBytes<=10);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('command help and the remote request gate are discoverable and bounded',()=>{
  const run=(args:string[],input?:string)=>spawnSync(cli,[...prefix,...args],{input,encoding:'utf8',timeout:10000});
  assert.match(run(['help','space','tree']).stdout,/Depth affects display only/);
  assert.match(run(['help','server']).stdout,/macOS-specific/);
  assert(JSON.parse(run(['help','--json']).stdout).topics.includes('remote'));
  assert.match(run(['remote','-oProxyCommand=bad','--','space','volume','/']).stderr,/Use fe remote/);
  assert.equal(run(['_remote-read'],JSON.stringify(['space','volume',os.tmpdir(),'--json'])).status,0);
  assert.match(run(['_remote-read'],JSON.stringify(['indexes','remove','demo'])).stderr,/read-only/);
  assert.match(run(['_remote-read'],JSON.stringify(['search','x','--fresh'])).stderr,/not allowed/);
  assert.match(run(['_remote-read'],'x'.repeat(16385)).stderr,/exceeds 16 KiB/);
});

test('saved tree reports compare complete totals without treating hidden children as deletions',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-compare-')));
  const root=path.join(dir,'data'),a=path.join(dir,'before.json'),b=path.join(dir,'after.json');
  const run=(...args:string[])=>execFileSync(cli,[...prefix,'space',...args,'--json'],{encoding:'utf8',timeout:12000});
  try{
    fs.mkdirSync(root);fs.writeFileSync(path.join(root,'old.txt'),'abc');fs.writeFileSync(path.join(root,'keep.txt'),'def');
    fs.writeFileSync(a,run('tree',root,'--depth','0'));
    fs.unlinkSync(path.join(root,'old.txt'));fs.writeFileSync(path.join(root,'new.txt'),'abc');
    fs.writeFileSync(b,run('tree',root,'--depth','1'));
    const compare=JSON.parse(run('compare',a,b));
    assert.equal(compare.childrenComplete,false);
    assert(!compare.entries.some((r:any)=>r.status==='added'||r.status==='removed'));
    assert.equal(compare.complete,true);
    assert(Number.isSafeInteger(compare.apparentDeltaBytes));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
