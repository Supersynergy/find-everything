import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {Database} from 'bun:sqlite';
import {socketRequest} from '../src/socket';

test('duplicate removals and internal metadata stay quiet while membership, user metadata and subtree removals advance', {timeout:30000}, async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-writes-')));
  const data=path.join(root,'cache'),helper=path.join(root,'events'),trigger=path.join(root,'packet');
  const cli=process.env.FE_TEST_CLI || process.execPath;
  const prefix=process.env.FE_TEST_CLI ? [] : [path.resolve('src/cli.ts')];
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(root,'config'),FE_EVENTS_HELPER:helper};
  const internal=path.join(data,'counts-one.sqlite'),user=path.join(root,'counts-one.sqlite');
  const removed=path.join(root,'gone'),tree=path.join(root,'gone-folder'),ignore=path.join(root,'.gitignore');
  let service:ReturnType<typeof spawn>|undefined,db:Database|undefined;
  async function until(check:()=>boolean){
    const end=Date.now()+6000;
    while(!check()){assert(Date.now()<end,'event checkpoint timed out');await new Promise(r=>setTimeout(r,20));}
  }
  try {
    fs.writeFileSync(user,'user');
    const dated=path.join(root,'dated-folder');fs.mkdirSync(dated);
    for(const args of [['index',root,'--name','one','--exhaustive'],['prepare','--index','one']])
      execFileSync(cli,[...prefix,...args],{env,timeout:10000,stdio:'pipe'});
    fs.writeFileSync(internal,'cache');fs.writeFileSync(ignore,'');
    fs.writeFileSync(helper,`#!${process.execPath}
import fs from 'node:fs';
let input='';for await(const chunk of process.stdin)input+=chunk;
const root=JSON.parse(input).roots[0].path,file=${JSON.stringify(trigger)};
let last=0;
setInterval(()=>{if(!fs.existsSync(file))return;const packet=JSON.parse(fs.readFileSync(file,'utf8'));
if(packet.cursor===last)return;last=packet.cursor;
console.log(JSON.stringify({...packet,root,uuid:'fixture',cursor:String(last)}));},10);
`,{mode:0o700});
    const sock=path.join(root,'s.sock');
    service=spawn(cli,[...prefix,'serve','--socket',sock,'--live','--live-index','one'],{env,stdio:'ignore'});
    await until(()=>fs.existsSync(sock+'.json'));
    db=new Database(path.join(data,'live.sqlite'),{readonly:true});db.exec('PRAGMA busy_timeout=1000');
    let cursor=0;
    const send=async(events:{path:string;flags:number}[])=>{
      cursor++;
      fs.writeFileSync(trigger+'.tmp',JSON.stringify({cursor,events:[...events,{path:root,flags:16}]}));
      fs.renameSync(trigger+'.tmp',trigger);
      await until(()=>db!.query('SELECT cursor FROM streams WHERE root=?').get(root)?.cursor===String(cursor));
      return db!.query("SELECT revision FROM scopes WHERE name='one'").get().revision as number;
    };
    const revision=await send([removed,tree,internal,ignore].map((p,i)=>({path:p,flags:[512,512|131072,256,256][i]})));
    const row=(p:string)=>db!.query("SELECT present,tree FROM changes WHERE scope='one' AND path=?").get(p);
    assert.equal(row(ignore).present,1);assert.equal(row(internal).present,1);
    assert.deepEqual(row(tree),{present:0,tree:1});
    assert.equal(await send([{path:removed,flags:512},{path:internal,flags:4096}]),revision);
    fs.appendFileSync(user,' changed');
    assert.equal(await send([{path:user,flags:4096}]),revision+1);
    assert.equal(row(user).present,1);
    assert.equal(await send([{path:tree,flags:512|131072}]),revision+2);
    fs.writeFileSync(removed,'returned');fs.unlinkSync(internal);
    await send([{path:removed,flags:256},{path:internal,flags:512}]);
    assert.equal(row(removed).present,1);assert.equal(row(internal).present,0);
    if(process.platform==='darwin'){
      for(const args of [['properties','--index','one'],['properties','--created','--index','one']])
        execFileSync(cli,[...prefix,...args],{env,timeout:10000,stdio:'pipe'});
      const before=db.query("SELECT revision FROM scopes WHERE name='one'").get().revision;
      const beforeStats=[user,dated].map(p=>{const s=fs.statSync(p);return [s.size,s.mtimeMs];});
      const setFile=execFileSync('xcrun',['-f','SetFile'],{encoding:'utf8'}).trim();
      for(const p of [user,dated])execFileSync(setFile,['-d','01/02/2020 03:04:05',p]);
      assert.deepEqual([user,dated].map(p=>{const s=fs.statSync(p);return [s.size,s.mtimeMs];}),beforeStats);
      assert.equal(await send([{path:user,flags:4096},{path:dated,flags:4096}]),before+1);
      assert.deepEqual(row(dated),{present:1,tree:0});assert.deepEqual(row(user),{present:1,tree:0});
      const r=await socketRequest(sock,'/v1/search?'+new URLSearchParams({q:'dc:>7d sort:name',index:'one',limit:'50'}));
      assert.ok(r.paths.includes(user)&&r.paths.includes(dated+'/'));
    }
  } finally {
    db?.close();
    if(service&&service.exitCode===null&&service.signalCode===null){const done=once(service,'exit');service.kill();await done;}
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('live updates accept shallow .gg workspace files and reject deeper noise', {timeout:30000}, async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-gg-live-')));
  const data=path.join(root,'cache'),helper=path.join(root,'events'),trigger=path.join(root,'packet');
  const cli=process.env.FE_TEST_CLI || process.execPath;
  const prefix=process.env.FE_TEST_CLI ? [] : [path.resolve('src/cli.ts')];
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:path.join(root,'config'),FE_EVENTS_HELPER:helper};
  const direct=path.join(root,'.gg/handoff-durchsatz-analyse-20261128.md');
  const boundary=path.join(root,'.gg/notes/reports/summary.md');
  const deep=path.join(root,'.gg/notes/reports/archive/deep-noise.md');
  let service:ReturnType<typeof spawn>|undefined,db:Database|undefined;
  async function until(check:()=>boolean){
    const end=Date.now()+6000;
    while(!check()){assert(Date.now()<end,'event checkpoint timed out');await new Promise(r=>setTimeout(r,20));}
  }
  try {
    execFileSync(cli,[...prefix,'index',root,'--name','one'],{env,timeout:10000,stdio:'pipe'});
    for(const file of [direct,boundary,deep]){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'workspace');}
    fs.writeFileSync(helper,`#!${process.execPath}
import fs from 'node:fs';
let input='';for await(const chunk of process.stdin)input+=chunk;
const root=JSON.parse(input).roots[0].path,file=${JSON.stringify(trigger)};
let last=0;
setInterval(()=>{if(!fs.existsSync(file))return;const packet=JSON.parse(fs.readFileSync(file,'utf8'));
if(packet.cursor===last)return;last=packet.cursor;
console.log(JSON.stringify({...packet,root,uuid:'fixture',cursor:String(last)}));},10);
`,{mode:0o700});
    const sock=path.join(root,'s.sock');
    service=spawn(cli,[...prefix,'serve','--socket',sock,'--live','--live-index','one'],{env,stdio:'ignore'});
    await until(()=>fs.existsSync(sock+'.json'));
    db=new Database(path.join(data,'live.sqlite'),{readonly:true});db.exec('PRAGMA busy_timeout=1000');
    fs.writeFileSync(trigger,JSON.stringify({cursor:1,events:[...[direct,boundary,deep].map(p=>({path:p,flags:256})),{path:root,flags:16}]}));
    await until(()=>db!.query('SELECT cursor FROM streams WHERE root=?').get(root)?.cursor==='1');
    const row=(p:string)=>db!.query("SELECT present,tree FROM changes WHERE scope='one' AND path=?").get(p);
    assert.equal(row(direct)?.present,1);
    assert.equal(row(boundary)?.present,1);
    assert(row(deep)==null,'deep .gg noise must not enter the live journal');
    const search=(q:string)=>socketRequest(sock,'/v1/search?'+new URLSearchParams({q,index:'one',limit:'20'}));
    assert.deepEqual((await search('gg/handoff-durchsatz-analyse-20261128.md view:smart omit:none match:names')).paths,[direct]);
    assert.deepEqual((await search('gg/notes/reports/summary.md view:smart omit:none match:names')).paths,[boundary]);
    assert.deepEqual((await search('gg/notes/reports/archive/deep-noise.md view:smart omit:none match:names')).paths,[]);
  } finally {
    db?.close();
    if(service&&service.exitCode===null&&service.signalCode===null){const done=once(service,'exit');service.kill();await done;}
    fs.rmSync(root,{recursive:true,force:true});
  }
});
