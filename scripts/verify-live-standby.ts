import {Database} from 'bun:sqlite';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';

const cli=process.env.FE_TEST_CLI??join(homedir(),'Applications/Find Everything.app/Contents/Helpers/fe');
const probe=process.env.FE_TEST_IO_PROBE;
const sandbox=realpathSync(mkdtempSync(join(tmpdir(),'fe-standby-test-'))),root=join(sandbox,'files'),cache=join(sandbox,'cache');
const env={...process.env,FE_CONFIG_DIR:join(sandbox,'config'),FE_DATA_DIR:cache,FE_FAVORITES_FILE:join(sandbox,'pins.json'),
  FE_LEARNING_FILE:join(sandbox,'learning.json'),FE_EVENTS_HELPER:join(cli,'../fe-events'),FE_STANDBY_REPORT:'1'};
const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...args,'--json'],{env,encoding:'utf8',timeout:10000}));
const journal=(sql:string)=>{
  const db=new Database(join(cache,'live.sqlite'),{readonly:true});
  try{return db.query(sql).get();}finally{db.close();}
};
const cursor='SELECT cursor FROM streams WHERE cursor IS NOT NULL';
const windows:any[]=[];
async function window() {
  const child=Bun.spawn([process.execPath,'scripts/live-standby.ts',cli,'6'],{env,stderr:'pipe',stdout:'pipe'});
  const details=new Response(child.stderr).text(), output=child.stdout.getReader();
  let ready:any,io:any;
  try{
    let line='';
    while(!line.includes('\n')){
      const {done,value}=await output.read();if(done)break;
      line+=new TextDecoder().decode(value);
    }
    assert(line.trim(),'direct watcher did not report readiness: '+await Promise.race([details,Bun.sleep(10).then(()=>'not yet available')]));
    ready=JSON.parse(line.split('\n')[0]);
    assert.equal(ready.ready,true);
    assert.equal(typeof ready.startupMs,'number');
    if(probe){
      await Bun.sleep(2100);
      io=JSON.parse(execFileSync(probe,[String(ready.workerPid)],{encoding:'utf8',timeout:3000}));
      assert(io.writeBytes>=0&&io.readBytes>=0);
    }
  }finally{
    output.releaseLock();
    assert.equal(await child.exited,0,await details);
  }
  assert.throws(()=>process.kill(ready.workerPid,0),{code:'ESRCH'},'journal worker exited');
  assert.equal((journal("SELECT problem FROM scopes WHERE name='demo'") as any).problem,null);
  windows.push({...ready,io});
  return ready;
}
try{
  mkdirSync(root);
  const before=join(root,'before.txt'),edited=join(root,'edited.txt'),added=join(root,'new.mp4');
  writeFileSync(before,'before');writeFileSync(edited,'first');
  run('index',root,'--name','demo');run('prepare','--index','demo');
  const snapshot=join(cache,'index-demo.txt'),accelerator=join(cache,'search-demo.sqlite');
  const bytes=readFileSync(snapshot),acceleratorBytes=readFileSync(accelerator),stamp=statSync(snapshot).mtimeMs;
  writeFileSync(join(root,'first-window.txt'),'establish a durable cursor');
  const first=await window(),checkpoint=journal(cursor);
  assert.ok(checkpoint,'first window committed its journal cursor');
  rmSync(before);writeFileSync(added,'created in standby');writeFileSync(edited,'changed in standby');
  assert.deepEqual(journal(cursor),checkpoint,'no process commits filesystem events between windows');
  const second=await window();
  assert.notEqual(first.workerPid,second.workerPid);
  assert.notDeepEqual(journal(cursor),checkpoint);
  for(const [name,present] of [['before.txt',0],['edited.txt',1],['new.mp4',1]] as const){
    const suffix=JSON.stringify('%/'+name).replace(/^"|"$/g,"'");
    assert.equal((journal("SELECT present FROM merged_changes WHERE scope='demo' AND path LIKE "+suffix) as any)?.present,present,name);
  }
  assert.deepEqual(readFileSync(accelerator),acceleratorBytes,'standby does not rewrite the search accelerator');
  assert.deepEqual(readFileSync(snapshot),bytes);assert.equal(statSync(snapshot).mtimeMs,stamp);
  const search=(q:string)=>run('search',q,'--index','demo','--snapshot').paths;
  assert.deepEqual(search('new.mp4'),[added]);assert.deepEqual(search('before'),[]);
  console.log(JSON.stringify({passed:true,windows,replayed:['create','modify','delete'],snapshotUnchanged:true,acceleratorUnchanged:true,ioScope:probe?'Darwin per journal process before shutdown':null}));
}finally{rmSync(sandbox,{recursive:true,force:true});}
