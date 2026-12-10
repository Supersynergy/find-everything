import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {parseQuery} from '../src/engine';
import {relevanceScore} from '../src/search-ranking';

test('large (>4096) prefix bucket streaming, multi-word FTS intersection and deferred directory join preserve exact relevance order with zero count-journal wear',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fe-perf-wear-')),root=path.join(dir,'files'),cache=path.join(dir,'cache');
  fs.mkdirSync(root);
  const env={...process.env,FE_DATA_DIR:cache,FE_CONFIG_DIR:path.join(dir,'config')};
  const exe=process.env.FE_TEST_CLI||process.execPath,prefix=process.env.FE_TEST_CLI?[]:[path.resolve('src/cli.ts')];
  const run=(...args:string[])=>JSON.parse(execFileSync(exe,[...prefix,...args,'--json'],{env,encoding:'utf8',timeout:30000}));
  try{
    run('index',root,'--name','demo');
    const files:string[]=[
      path.join(root,'s'),
      path.join(root,'s.md'),
      path.join(root,'s.json'),
      path.join(root,'s.a.b.md'),
      path.join(root,'Safari.app'),
      path.join(root,'Slack.app'),
      path.join(root,'Shortcuts.app'),
      path.join(root,'secret societies alpha.md'),
      path.join(root,'secret societies beta.pdf'),
      path.join(root,'secret other.md'),
      path.join(root,'other-s-hit.pdf'),
    ];
    const exts=['pdf','md','unknownext','ts','json','o'];
    for(let i=0;i<5200;i++){
      const ext=exts[i%exts.length];
      files.push(path.join(root,`sub-${i%37}`,`sample-${String(i).padStart(5,'0')}${ext==='unknownext'?'':'.'+ext}`));
    }
    fs.writeFileSync(path.join(cache,'index-demo.txt'),files.join('\n')+'\n');
    run('prepare','--index','demo');

    const checkProgram=`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const {searchPrepared}=await import(${JSON.stringify(path.resolve('src/path-search.ts'))});
      const {parseQuery}=await import(${JSON.stringify(path.resolve('src/engine.ts'))});
      const {relevanceScore}=await import(${JSON.stringify(path.resolve('src/search-ranking.ts'))});
      const {countCachePath,writeExactCounts,readExactCounts}=await import(${JSON.stringify(path.resolve('src/count-cache.ts'))});

      const files=${JSON.stringify(files)};
      for(const query of ['s view:smart omit:none match:names','sa view:smart omit:none match:names','secret societies view:smart omit:none match:names']){
        const pq=parseQuery(query);
        const terms=pq.fuzzy.map(t=>t.toLowerCase());
        const matching=files.filter(p=>{
          const name=path.basename(p).toLowerCase();
          return terms.every(t=>name.includes(t));
        });
        const expected=[...matching].sort((a,b)=>
          relevanceScore(a,pq)-relevanceScore(b,pq)||
          (path.basename(a).toLowerCase()<path.basename(b).toLowerCase()?-1:path.basename(a).toLowerCase()>path.basename(b).toLowerCase()?1:files.indexOf(a)-files.indexOf(b))
        );
        const t0=performance.now();
        const preview=searchPrepared('demo',pq,1000,0,true);
        const previewMs=performance.now()-t0;
        assert.equal(preview.provisional,true,query);
        assert.deepEqual(preview.paths,expected.slice(0,preview.paths.length),query+' preview');
        assert(previewMs<250,'Preview too slow: '+previewMs+'ms for '+query);

        const full=searchPrepared('demo',pq,1000,0,false);
        assert.equal(full.coverage.matched,expected.length,query+' count');
        assert.deepEqual(full.paths,expected.slice(0,1000),query+' page0');

        if(expected.length>1000){
          const page1=searchPrepared('demo',pq,500,1000,false);
          assert.deepEqual(page1.paths,expected.slice(1000,1500),query+' page1');
        }
      }

      // Zero sidecar journal wear & no-op write deduplication check
      writeExactCounts('demo','k1',{total:100,known:80,matched:80});
      const countFile=countCachePath('demo');
      assert(fs.existsSync(countFile));
      assert(!fs.existsSync(countFile+'-journal'),'Count cache must not leave rollback journal files on SSD');
      assert(!fs.existsSync(countFile+'-wal'),'Count cache must not create WAL sidecars on SSD');
      const mtime1=fs.statSync(countFile).mtimeMs;
      await new Promise(r=>setTimeout(r,25));
      writeExactCounts('demo','k1',{total:100,known:80,matched:80});
      const mtime2=fs.statSync(countFile).mtimeMs;
      assert.equal(mtime2,mtime1,'Identical count writes must be skipped to prevent SSD wear');
      assert.deepEqual(readExactCounts('demo','k1'),{total:100,known:80,matched:80});
    `;
    const program=path.join(dir,'check.mjs');fs.writeFileSync(program,checkProgram); // Linux caps one argument at 128 KiB
    execFileSync(process.execPath,[program],{env,encoding:'utf8',timeout:30000});
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
