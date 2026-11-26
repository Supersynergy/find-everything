import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {socketRequest} from '../src/socket';

test('name mode excludes ancestor-only hits; opt-in unions indexed content before global sort and paging',async()=>{
  const tmp=realpathSync(mkdtempSync(path.join(tmpdir(),'fe-search-scope-'))),root=path.join(tmp,'docs'),cache=path.join(tmp,'cache');
  const socket=path.join(tmp,'s');
  const env={...process.env,FE_DATA_DIR:cache,FE_CONFIG_DIR:path.join(tmp,'config'),FE_LEARNING_FILE:path.join(tmp,'learn.json'),FE_FAVORITES_FILE:path.join(tmp,'pins.json')};
  const cli=process.env.FE_TEST_CLI||process.execPath,source=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const run=(...args:string[])=>JSON.parse(execFileSync(cli,[...source,...args,'--json'],{env,encoding:'utf8',timeout:12000}));
  const create=(rel:string,text:string,age:number)=>{
    const file=path.join(root,rel),time=(Date.now()/1000)-age;
    mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,text);utimesSync(file,time,time);
    return file;
  };
  const search=(q:string,limit=20,offset=0,phase='')=>socketRequest(socket,'/v1/search?'+new URLSearchParams({q,index:'demo',limit:String(limit),offset:String(offset),...(phase?{phase}:{})}));
  let service:ReturnType<typeof spawn>|undefined;
  try{
    const pathOnly=create('videos/metadata.log','unrelated memo',10);
    const nameOnly=create('docs/video-clip.mp4','video is not extracted from mp4',120);
    const both=create('docs/video-notes.txt','video Clip',90);
    const contentOnly=create('docs/report.txt','latest video clip',30);
    const elsewhere=create('other/meeting.md','video clip',60);
    const cacheFile=path.join(cache,'content-demo.sqlite');
    run('index',root,'--name','demo');
    assert.deepEqual(run('search','video ext:log match:names','--index','demo','--snapshot').paths,[]);
    assert.deepEqual(run('search','video ext:log','--index','demo','--snapshot').paths,[pathOnly],'legacy CLI path matching');
    assert.equal(existsSync(cacheFile),false,'no implicit content work');
    run('content','index','--index','demo');
    assert.deepEqual(run('search','video ext:md match:contents','--index','demo','--snapshot').paths,[elsewhere],'streaming union');
    run('prepare','--index','demo');
    run('properties','--index','demo');
    service=spawn(cli,[...source,'serve','--socket',socket,'--parent'],{env,stdio:'ignore'});
    const deadline=performance.now()+7000;
    while(!existsSync(socket+'.json')&&service.exitCode===null&&performance.now()<deadline)await new Promise(r=>setTimeout(r,40));
    assert(existsSync(socket+'.json'),'socket listening');
    const filter=' ext:mp4;txt;md;log sort:new';
    const names='video match:names'+filter,contents='video match:contents'+filter;
    assert.deepEqual((await search(names)).paths,[both,nameOnly]);
    const preview=await search(contents,20,0,'preview');
    assert.equal(preview.provisional,true);
    assert.deepEqual(preview.paths,[both,nameOnly]);
    const first=await search(contents,2),second=await search(contents,2,2);
    assert.deepEqual(first.paths,[contentOnly,elsewhere]);
    assert.deepEqual(second.paths,[both,nameOnly]);
    assert.equal(first.coverage.matched,4);
    assert.equal(first.nextOffset,2);
    assert.equal(second.nextOffset,null);
    assert.equal(first.snapshotId,second.snapshotId);
    assert.notEqual(first.snapshotId,(await search(names)).snapshotId);
    assert.deepEqual((await search(`video match:contents ext:txt in:"${root}/docs" !notes`)).paths,[contentOnly]);
    assert.deepEqual((await search('literal:"video clip" ext:txt case:yes match:contents')).paths,[contentOnly]);
    assert.deepEqual((await search('unmatched|video match:contents ext:md')).paths,[elsewhere]);
    assert.deepEqual((await search('video match:names ext:log in:videos')).paths,[]);
    assert.deepEqual((await search('content:video match:names ext:md')).paths,[elsewhere]);
    writeFileSync(contentOnly,'replacement content');
    assert.deepEqual((await search(contents)).paths,[elsewhere,both,nameOnly],'changed content never replays a cached match');
    assert.deepEqual((await search(names)).paths,[both,nameOnly],'switch back to name-only');
  }finally{
    if(service?.exitCode===null&&service.signalCode===null){
      service.kill('SIGTERM');
      await new Promise<void>(r=>service!.once('close',()=>r()));
    }
    rmSync(tmp,{recursive:true,force:true});
  }
});
