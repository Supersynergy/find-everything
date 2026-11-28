import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {socketRequest} from '../src/socket';

test('standby socket finds a new matching video even after an older nonempty query, then sorts before paging',async()=>{
  const dir=realpathSync(mkdtempSync(path.join(tmpdir(),'fe-fresh-file-'))),root=path.join(dir,'docs'),cache=path.join(dir,'cache');
  const socket=path.join(dir,'run','s');
  const env={...process.env,FE_DATA_DIR:cache,FE_CONFIG_DIR:path.join(dir,'config'),FE_LEARNING_FILE:path.join(dir,'learning.json'),FE_FAVORITES_FILE:path.join(dir,'pins.json')};
  const cli=process.env.FE_TEST_CLI||process.execPath,source=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...source,...args,'--json'],{env,encoding:'utf8',timeout:18000}));
  const create=(rel:string,data:string,date=Date.now())=>{
    const file=path.join(root,rel);mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,data);utimesSync(file,date/1000,date/1000);return file;
  };
  const search=(q:string,limit=100,offset=0,phase='')=>socketRequest(socket,'/v1/search?'+new URLSearchParams({q,index:'demo',limit:String(limit),offset:String(offset),...(phase?{phase}:{})}));
  let service:ReturnType<typeof spawn>|undefined;
  try{
    const old=create('archive/old-video.mp4','longest fixture',Date.now()-86400_000);
    create('.ignore','ignored/\n');
    const app=path.join(root,'applications','Paintbox.app');mkdirSync(app,{recursive:true});
    const doc=create('docs/Paintbox.md','application manual',Date.now()-3600_000);
    run('index',root,'--name','demo','--respect-ignore');run('prepare','--index','demo');
    const snapshot=path.join(cache,'index-demo.txt'),original=readFileSync(snapshot),stamp=statSync(snapshot).mtimeMs;
    service=spawn(cli,[...source,'serve','--socket',socket,'--parent'],{env,stdio:'ignore'});
    const deadline=performance.now()+7000;
    while(!existsSync(socket+'.json')&&service.exitCode===null&&performance.now()<deadline)await new Promise(r=>setTimeout(r,40));
    assert(existsSync(socket+'.json'),'standby socket listening');
    // The real app passes explicit visibility options. Test fixtures live
    // below macOS /private, which the generic smart preset otherwise omits.
    const q='video.mp4 sort:new view:smart omit:none match:names';
    assert.deepEqual((await search(q,1)).paths,[old]);

    const now=create('exports/today/video.mp4','new');
    const ignored=create('ignored/hidden-video.mp4','must stay hidden');
    const outside=path.join(dir,'outside-video.mp4');writeFileSync(outside,'out of scope');
    const page1=await search(q,1);
    assert.deepEqual(page1.paths,[now]);
    assert.equal(page1.coverage.matched,2);
    assert.equal(page1.coverage.metadataUnknown,0);
    assert.equal(page1.properties[0].size,3);
    assert.equal(page1.properties[0].mtime,statSync(now).mtimeMs);
    assert.equal(page1.nextOffset,1);
    const page2=await search(q,1,1);
    assert.deepEqual(page2.paths,[old]);assert.equal(page2.nextOffset,null);
    assert.equal(page1.snapshotId,page2.snapshotId);
    const workspace=create('.gg/handoff-durchsatz-analyse-20261128.md','workspace handoff');
    const rescued=await search('handoff-durchsatz-analyse-20261128.md view:smart omit:none match:names');
    assert.deepEqual(rescued.paths,[workspace]);
    assert.equal(rescued.engine,'verified-filename');
    for(const sort of ['old','big','name']){
      const result=await search('video.mp4 sort:'+sort);
      assert.deepEqual(result.paths,[old,now],sort);
      assert(!result.paths.includes(ignored)&&!result.paths.includes(outside));
    }
    assert(!(await search(q,5,0,'preview')).paths.includes(now),'no directory discovery in preview');
    assert.deepEqual(run('search',q,'--index','demo','--snapshot').paths,[old],'standalone CLI snapshot remains unchanged');
    assert.equal((await search('Paintbox view:smart omit:none')).paths[0].replace(/\/$/,''),app);
    const size=await search('Paintbox view:smart omit:none sort:path-desc');
    assert.equal(size.paths[0],doc,'explicit sort overrides app preference');
    assert.deepEqual(readFileSync(snapshot),original);
    assert.equal(statSync(snapshot).mtimeMs,stamp);
  }finally{
    if(service?.exitCode===null&&service.signalCode===null){
      service.kill('SIGTERM');
      await new Promise<void>(r=>service!.once('close',()=>r()));
    }
    rmSync(dir,{recursive:true,force:true});
  }
});
