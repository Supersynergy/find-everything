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
