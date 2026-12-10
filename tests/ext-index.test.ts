import {test} from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Database} from 'bun:sqlite';

const CLI=path.resolve('src/cli.ts');

function runCli(args:string[],env:NodeJS.ProcessEnv){
  return JSON.parse(execFileSync(process.execPath,[CLI,...args],{env,encoding:'utf8'}));
}

test('file_ext covering index finds all >1000 audio, video, and pdf files across all folders including sort:new',()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-ext-index-')));
  const data=path.join(dir,'data'),config=path.join(dir,'config'),root=path.join(dir,'files');
  const folders=[path.join(root,'music'),path.join(root,'downloads'),path.join(root,'.hidden-media'),path.join(root,'projects','clips')];
  for(const f of folders)fs.mkdirSync(f,{recursive:true});
  // Create 1,250 audio files (including .m4b, .opus, .midi, .m4r, .alac), 1,100 video files (including .ogv, .mts, .av1, .braw), 1,050 PDFs, and modern archives (.zst, .zstd, .iso, .lz4).
  const audioExts=['mp3','wav','m4a','flac','ogg','opus','m4b','midi','m4r','alac'];
  const videoExts=['mp4','mov','mkv','webm','ogv','mts','av1','braw'];
  const archiveExts=['zip','7z','zst','zstd','lz4','iso','tar','xz'];
  for(let i=0;i<1250;i++){
    const ext=audioExts[i%audioExts.length];
    fs.writeFileSync(path.join(folders[i%folders.length],`track-${i}.${ext}`),'a');
  }
  for(let i=0;i<1100;i++){
    const ext=videoExts[i%videoExts.length];
    fs.writeFileSync(path.join(folders[i%folders.length],`clip-${i}.${ext}`),'v');
  }
  for(let i=0;i<1050;i++){
    fs.writeFileSync(path.join(folders[i%folders.length],`doc-${i}.pdf`),'p');
  }
  for(let i=0;i<24;i++){
    const ext=archiveExts[i%archiveExts.length];
    fs.writeFileSync(path.join(folders[i%folders.length],`pack-${i}.${ext}`),'z');
  }
  const env={...process.env,FE_DATA_DIR:data,FE_CONFIG_DIR:config};
  try{
    execFileSync(process.execPath,[CLI,'index',root,'--name','media','--exhaustive'],{env,stdio:'pipe'});
    execFileSync(process.execPath,[CLI,'prepare','--index','media'],{env,stdio:'pipe'});

    // Verify file_ext covering index exists and SQLite uses it for extension counts.
    const db=new Database(path.join(data,'search-media.sqlite'),{readonly:true});
    try{
      assert.equal(db.query("SELECT value FROM meta WHERE key='extIndexed'").get()?.value,'1');
      const plan=db.query("EXPLAIN QUERY PLAN SELECT count(*) FROM files f WHERE (CASE WHEN instr(f.nameKey,'.')=0 THEN '' ELSE substr(f.nameKey,length(rtrim(f.nameKey,replace(f.nameKey,'.','')))+1) END) IN ('mp3','wav','m4b')").all() as any[];
      assert(plan.some(p=>String(p.detail).includes('file_ext')),`expected file_ext index in plan: ${JSON.stringify(plan)}`);
    }finally{db.close();}

    // Verify ALL >1000 matches are counted & reachable past offset 1000 (not capped at 1000+).
    const audioAll=runCli(['search','type:audio','--index','media','--limit','50','--offset','1200','--json'],env);
    assert.equal(audioAll.coverage.matched,1250,'must find all 1250 audio files across all folders');
    assert.equal(audioAll.paths.length,50,'deep page past 1000 must return remaining 50 rows');

    const audioNewest=runCli(['search','type:audio sort:new','--index','media','--limit','50','--offset','1200','--json'],env);
    assert.equal(audioNewest.coverage.matched,1250,'sort:new must include all audio files even when mtime is null');
    assert.equal(audioNewest.paths.length,50);

    const videoAll=runCli(['search','type:video','--index','media','--limit','100','--offset','1050','--json'],env);
    assert.equal(videoAll.coverage.matched,1100,'must find all 1100 video files across all folders');
    assert.equal(videoAll.paths.length,50);

    const pdfAll=runCli(['search','ext:pdf','--index','media','--limit','100','--offset','1000','--json'],env);
    assert.equal(pdfAll.coverage.matched,1050,'must find all 1050 PDF files across all folders');
    assert.equal(pdfAll.paths.length,50);

    const zipAll=runCli(['search','type:zip','--index','media','--limit','50','--json'],env);
    assert.equal(zipAll.coverage.matched,24,'must find all 24 archives including zst, zstd, lz4, iso');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60_000);
