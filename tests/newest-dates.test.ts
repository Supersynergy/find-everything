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
    const c=path.join(root,'new-in-standby.mp4');
    writeFileSync(c,'new since the last standby window');
    utimesSync(c,stamp-2,stamp-2);
    const accelerator=path.join(cache,'search-demo.sqlite'),before=readFileSync(accelerator);

    service=spawn(cli,[...prefix,'serve','--socket',socket,'--parent'],{env,stdio:'ignore'});
    const end=performance.now()+7000;
    while(!existsSync(socket+'.json')&&service.exitCode===null&&performance.now()<end)await Bun.sleep(25);
    assert(existsSync(socket+'.json'));
    const probe=process.env.FE_TEST_IO_PROBE;
    let peer:number|undefined,ioBefore:any;
    const usage=(pid:number)=>JSON.parse(execFileSync(probe!,[String(pid)],{encoding:'utf8',timeout:3000}));
    if(probe){
      const health=await socketRequest(socket,'/health');
      peer=health.search.pid;
      assert(peer);
      ioBefore=usage(peer!);
    }

    assert.deepEqual((await page(0,true)).paths,[a],'typing preview avoids extra I/O');
    const first=await page(),second=await page(1);
    assert.deepEqual(first.paths,[b]);assert.equal(first.properties[0].mtime,statSync(b).mtimeMs);
    assert.equal(first.properties[0].size,statSync(b).size);
    const third=await page(2);
    assert.deepEqual(second.paths,[c]);assert.deepEqual(third.paths,[a]);
    assert.equal(first.snapshotId,second.snapshotId);assert.equal(second.snapshotId,third.snapshotId);
    assert.equal(first.coverage.matched,3);
    assert.deepEqual(readFileSync(accelerator),before,'recent results never rewrite the prepared lookup');
    assert.equal(existsSync(path.join(cache,'counts-demo.sqlite')),false,'recent results do not persist a count cache');
    if(peer&&ioBefore){
      const io=usage(peer);
      console.log(JSON.stringify({kind:'newest-search-worker',readBytes:io.readBytes-ioBefore.readBytes,writeBytes:io.writeBytes-ioBefore.writeBytes}));
    }
    // Spotlight is disabled on the deployment Mac. Exercise a positive
    // metadata response with the real verifier and exclude an out-of-scope hit.
    const fake=path.join(temp,'outside.mp4');writeFileSync(fake,'outside');
    const script=`import {effectiveOptions} from './src/engine';import {collectRecent} from './src/recent-files';
      const r=await collectRecent('demo',effectiveOptions('demo'),async()=>${JSON.stringify([c,fake])});
      console.log(JSON.stringify({hits:r.spotlight,inside:r.rows.some(x=>x.path===${JSON.stringify(c)}),outside:r.rows.some(x=>x.path===${JSON.stringify(fake)})}));`;
    assert.deepEqual(JSON.parse(execFileSync(process.execPath,['-e',script],{env,encoding:'utf8',timeout:8000})),{hits:1,inside:true,outside:false});

    assert.deepEqual(readFileSync(snapshot),old);assert.equal(statSync(snapshot).mtimeMs,time);
  }finally{
    if(service?.exitCode===null&&service.signalCode===null){service.kill();await new Promise<void>(r=>service!.once('close',()=>r()));}
    rmSync(temp,{recursive:true,force:true});
  }
});
