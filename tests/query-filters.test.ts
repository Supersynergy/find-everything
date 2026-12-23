import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {parseQuery} from '../src/engine';
import {queryMatcher} from '../src/query-match';

test('Everything-style filters parse into structural constraints',()=>{
  assert.equal(parseQuery('folder:').constraints[0].entry,'folder');
  assert.equal(parseQuery('type:file').constraints[0].entry,'file');
  const folderWord=parseQuery('folder:report');
  assert.equal(folderWord.constraints[0].entry,'folder');assert.deepEqual(folderWord.fuzzy,['report']);
  assert.equal(parseQuery('empty:').constraints[0].special,'empty');
  assert.equal(parseQuery('dupe:').constraints[0].special,'dupe');
  assert.ok(Math.abs(parseQuery('dm:4h').dmFilter!.days-4/24)<1e-9);
  assert.equal(parseQuery('dm:2w').dmFilter!.days,14);
  assert.equal(parseQuery('dm:3d').dmFilter!.days,3);
  assert.throws(()=>parseQuery('startwith:a*b'),/startwith/);
  const match=(q:string)=>queryMatcher(parseQuery(q));
  assert.ok(match('folder:')('/a/b/')&&!match('folder:')('/a/b.txt'));
  assert.ok(match('file:')('/a/b.txt')&&!match('file:')('/a/b/'));
  assert.ok(match('startwith:Rep')('/x/report.pdf')&&!match('startwith:rep')('/rep/xreport.pdf'));
  assert.ok(match('endwith:final.pdf')('/x/a_FINAL.pdf')&&!match('endwith:final')('/x/final.pdf'));
  assert.ok(!match('empty:')('/a/'),'children are unknown without the lookup');
});

const cli=path.resolve('src/cli.ts');
test('new filters select the same rows from the prepared lookup and the stream',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-filters-'))),root=path.join(dir,'files');
  const env={...process.env,FE_DATA_DIR:path.join(dir,'data'),FE_CONFIG_DIR:path.join(dir,'config')};
  const search=(q:string,e=env)=>JSON.parse(execFileSync(process.execPath,[cli,'search',q,'--index','demo','--json','--snapshot'],{env:e,stdio:['ignore','pipe','pipe']}).toString());
  const rel=(r:any)=>r.paths.map((p:string)=>path.relative(root,p)+(p.endsWith('/')?'/':'')).sort();
  try{
    const file=(p:string,body='x')=>{fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),body);};
    file('report/plan.md');file('a/report.pdf');file('b/report.pdf');file('b/zero-report.txt','');file('IMG_001.jpg');file('photo_final.jpg');
    fs.mkdirSync(path.join(root,'empty-report'));
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    // Stream (no lookup yet): structural and name filters work, special ones explain what they need.
    fs.rmSync(path.join(dir,'data','search-demo.sqlite'),{force:true});
    assert.deepEqual(rel(search('report folder:')),['empty-report/','report/']);
    assert.deepEqual(rel(search('startwith:img')),['IMG_001.jpg']);
    const failed=spawnSync(process.execPath,[cli,'search','dupe:','--index','demo','--json','--snapshot'],{env});
    assert.match(failed.stderr.toString(),/dupe: needs the prepared lookup/);
    execFileSync(process.execPath,[cli,'prepare','--index','demo'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[cli,'properties','--index','demo'],{env,stdio:'pipe'});
    assert.deepEqual(rel(search('report folder:')),['empty-report/','report/']);
    assert.deepEqual(rel(search('report type:file')),['a/report.pdf','b/report.pdf','b/zero-report.txt','report/plan.md']);
    assert.deepEqual(rel(search('startwith:img')),['IMG_001.jpg']);
    assert.deepEqual(rel(search('endwith:final.jpg')),['photo_final.jpg']);
    assert.deepEqual(rel(search('dupe: ext:pdf')),['a/report.pdf','b/report.pdf']);
    assert.deepEqual(rel(search('report empty:')),['b/zero-report.txt','empty-report/']);
    assert.ok(search('dm:2h ext:pdf').paths.length===2,'just written files are within 2 hours');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);
