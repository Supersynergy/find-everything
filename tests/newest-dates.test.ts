import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {socketRequest} from '../src/socket';

test('newest view corrects still-indexed dates before sorting and paging, without a watcher or rebuild',async()=>{
  const temp=realpathSync(mkdtempSync(path.join(tmpdir(),'fe-dates-'))),root=path.join(temp,'docs'),cache=path.join(temp,'cache');
  const socket=path.join(temp,'s'),env={...process.env,FE_DATA_DIR:cache,FE_CONFIG_DIR:path.join(temp,'config'),FE_LEARNING_FILE:path.join(temp,'learn.json')};
  const cli=process.env.FE_TEST_CLI||process.execPath,prefix=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...prefix,...args,'--json'],{env,encoding:'utf8',timeout:12000}));
  const q='sort:new view:smart omit:none match:names';
  const page=(offset=0,preview=false)=>socketRequest(socket,'/v1/search?'+new URLSearchParams({q,index:'demo',limit:'1',offset:String(offset),...(preview?{phase:'preview'}:{})}));
  const a=path.join(root,'cached-first.txt'),b=path.join(root,'recently-edited.txt');
  let service:ReturnType<typeof spawn>|undefined;
  try{
    mkdirSync(root);writeFileSync(a,'a');writeFileSync(b,'b');
    const stamp=Date.now()/1000;utimesSync(a,stamp-3600,stamp-3600);utimesSync(b,stamp-3700,stamp-3700);
    run('index',root,'--name','demo');run('prepare','--index','demo');run('properties','--index','demo');
    const snapshot=path.join(cache,'index-demo.txt'),old=readFileSync(snapshot),time=statSync(snapshot).mtimeMs;
    // The file is already indexed. No new event, query, folder walk or path
    // addition will tell the index its timestamp has changed.
    writeFileSync(b,'edited since the last standby window');
    service=spawn(cli,[...prefix,'serve','--socket',socket,'--parent'],{env,stdio:'ignore'});
    const end=performance.now()+7000;
    while(!existsSync(socket+'.json')&&service.exitCode===null&&performance.now()<end)await Bun.sleep(25);
    assert(existsSync(socket+'.json'));
    assert.deepEqual((await page(0,true)).paths,[a],'typing preview avoids extra I/O');
    const first=await page(),second=await page(1);
    assert.deepEqual(first.paths,[b]);assert.equal(first.properties[0].mtime,statSync(b).mtimeMs);
    assert.equal(first.properties[0].size,statSync(b).size);
    assert.deepEqual(second.paths,[a]);assert.equal(first.snapshotId,second.snapshotId);
    assert.equal(first.coverage.matched,2);
    assert.deepEqual(readFileSync(snapshot),old);assert.equal(statSync(snapshot).mtimeMs,time);
  }finally{
    if(service?.exitCode===null&&service.signalCode===null){service.kill();await new Promise<void>(r=>service!.once('close',()=>r()));}
    rmSync(temp,{recursive:true,force:true});
  }
});
