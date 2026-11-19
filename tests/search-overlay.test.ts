import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {Database} from 'bun:sqlite';
import {socketRequest} from '../src/socket';

// The live service compacts the hot `changes` layer into `merged_changes`; recent rows must be found in both.
// A final (non-preview) multi-term search with an explicit sort used to apply the whole journal
// backlog first and hit the 12 s reader limit. It must answer from the prepared lookup plus the
// verified recent journal, bounded in time, and say that the lookup is still catching up.
for(const layer of ['changes','merged_changes'])
test(`final searches stay bounded and fresh while a large journal backlog is pending (recent rows in ${layer})`,async()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-search-overlay-'))),data=path.join(dir,'data'),root=path.join(dir,'files'),socket=path.join(dir,'api.sock');
  fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(dir,'config'),FE_FINAL_SYNC_BUDGET_MS:'1'},cli=path.resolve('src/cli.ts');
  const old=path.join(root,'kiri-matrix-old.txt'),fresh=path.join(root,'kiri-vs-vmware-matrix-new.txt'),gone=path.join(root,'kiri-matrix-gone.txt'),unrelated=path.join(root,'unrelated.txt');
  let server:ReturnType<typeof spawn>|undefined,journal:Database|undefined;
  try{
    fs.writeFileSync(old,'old');fs.writeFileSync(gone,'gone');fs.writeFileSync(unrelated,'x');
    fs.utimesSync(old,new Date('2026-01-01'),new Date('2026-01-01'));
    execFileSync(process.execPath,[cli,'index',root,'--name','demo','--exhaustive'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[cli,'prepare','--index','demo'],{env,stdio:'pipe'});
    execFileSync(process.execPath,['--eval',`import {openLive} from ${JSON.stringify(path.resolve('src/delta.ts'))};openLive().close();`],{env});
    journal=new Database(path.join(data,'live.sqlite'));
    const snapshot=fs.statSync(path.join(data,'index-demo.txt'));
    journal.query("INSERT INTO scopes(name,stamp,revision,pid) VALUES ('demo',?,2,?)").run(snapshot.mtimeMs+':'+snapshot.size,process.pid);
    const backlog=journal.query("INSERT INTO changes VALUES('demo',?,0,0,?)");
    journal.transaction(()=>{for(let i=0;i<400000;i++)backlog.run(path.join(root,'missing-'+String(i).padStart(6,'0')),1+Math.floor(i/64));})();
    fs.writeFileSync(fresh,'fresh');fs.unlinkSync(gone);
    const revision=100000;
    journal.transaction(()=>{
      journal!.query(`INSERT INTO ${layer} VALUES('demo',?,1,0,?)`).run(fresh,revision);
      journal!.query(`INSERT INTO ${layer} VALUES('demo',?,0,0,?)`).run(gone,revision);
      journal!.query('UPDATE scopes SET revision=?').run(revision);
    })();
    server=spawn(process.execPath,[cli,'serve','--socket',socket],{env,stdio:'ignore'});
    const end=Date.now()+5000;while(!fs.existsSync(socket+'.json')){assert(Date.now()<end);await Bun.sleep(10);}
    const started=performance.now();
    const result=await socketRequest(socket,'/v1/search?'+new URLSearchParams({q:'kiri matrix sort:new view:all',index:'demo',limit:'10'}));
    assert(performance.now()-started<9000,'final search must not wait for the whole backlog');
    assert.equal(result.paths[0],fresh,'newest journal file leads sort:new');
    assert(result.paths.includes(old));
    assert(!result.paths.includes(unrelated));
    assert.equal(result.complete,false);
    assert(result.warnings.some((w:string)=>/catching up/.test(w)),'the backlog must be reported');
    const plain=await socketRequest(socket,'/v1/search?'+new URLSearchParams({q:'kiri matrix view:all',index:'demo',limit:'10'}));
    assert(plain.paths.includes(fresh)&&plain.paths.includes(old));
    assert(!plain.paths.includes(gone),'a journal tombstone must hide the stale prepared row');
    assert(!result.paths.includes(gone));
  }finally{
    journal?.close();server?.kill('SIGKILL');
    fs.rmSync(dir,{recursive:true,force:true});
  }
},120000);
