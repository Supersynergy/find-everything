import {test} from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {passPlan,rebaseExclude,priorityRoots,contentRoots} from '../src/scan-plan';
import {BASE_EXCLUDES,GG_SCAN_EXCLUDES,FD} from '../src/engine';

test('anchored and mid-slash excludes are rebased to each pass root',()=>{
  assert.equal(rebaseExclude('node_modules','/','/Users/u/Desktop'),'node_modules');
  assert.equal(rebaseExclude('**/.gg/*/*','/','/Users/u/Desktop'),'**/.gg/*/*');
  assert.equal(rebaseExclude('/Users/u/Desktop/skip','/','/Users/u/Desktop'),'/skip');
  assert.equal(rebaseExclude('Desktop/mid/slash','/Users/u','/Users/u/Desktop'),'/mid/slash');
  assert.equal(rebaseExclude('go/pkg','/','/Users/u/Desktop'),null);
  assert.equal(rebaseExclude('/dev','/','/Users/u'),null);
  assert.equal(rebaseExclude('/Users/u/Library','/','/Users/u/Library/Mobile Documents/x'),'excluded');
  assert.equal(rebaseExclude('/Users/u/*/cache','/','/Users/u/Desktop'),undefined);
  assert.equal(rebaseExclude('/Users/u/Desktop/*.tmp','/','/Users/u/Desktop'),'/*.tmp');
});

test('passPlan orders priority roots, excludes nested roots and ends with the rest',()=>{
  const plan=passPlan('/',['/Users/u/Desktop','/Users/u','/Users/u/Library','/Users/u/Library/Mobile Documents/c'],['/dev','node_modules'])!;
  assert.deepEqual(plan.map(p=>p.root),['/Users/u/Desktop','/Users/u','/Users/u/Library','/Users/u/Library/Mobile Documents/c','/']);
  assert.deepEqual(plan.find(p=>p.root==='/Users/u')!.excludes,['node_modules','/Desktop','/Library']);
  assert.deepEqual(plan.find(p=>p.root==='/Users/u/Library')!.excludes,['node_modules','/Mobile Documents/c']);
  assert.deepEqual(plan.at(-1)!.excludes,['/dev','node_modules','/Users/u']);
  assert.equal(plan.at(-1)!.entry,false);
  // Home as base: the rest pass runs where Home is in the order.
  const home=passPlan('/Users/u',priorityRoots('/Users/u'),[])!;
  assert.deepEqual(home.slice(-2).map(p=>p.root),['/Users/u','/Users/u/Library']);
  // An uncertain glob means one ordinary scan.
  assert.equal(passPlan('/',['/Users/u/Desktop'],['/Users/*/x']),undefined);
  assert.ok(!contentRoots('/Users/u').includes('/Users/u')&&!contentRoots('/Users/u').includes('/Users/u/Library'));
});

function tree(home:string){
  const file=(p:string,body='x')=>{fs.mkdirSync(path.dirname(path.join(home,p)),{recursive:true});fs.writeFileSync(path.join(home,p),body);};
  file('Desktop/a.txt');file('Desktop/.hidden.txt');file('Desktop/Documents/mid/slash/kept.txt');file('Desktop/skip/gone.txt');
  file('Documents/report.pdf');file('Documents/sub/deep.txt');file('Documents/mid/slash/gone.txt');file('Documents/node_modules/pkg/x.js');
  file('Downloads/.git/HEAD','ref');file('Downloads/.gitignore','ignored.log\n');file('Downloads/ignored.log');file('Downloads/kept.zip');
  file('.ignore','Pictures\n');file('Pictures/photo.jpg');
  file('BASE/projects/app/main.ts');file('BASE/notes.md');
  file('Library/Mobile Documents/com~apple~CloudDocs/icloud.txt');file('Library/Prefs/p.plist');
  file('Music/song.mp3');file('loose.txt');
  fs.mkdirSync(path.join(home,'..','elsewhere'),{recursive:true});fs.writeFileSync(path.join(home,'..','elsewhere','e.txt'),'x');
  fs.symlinkSync(path.join(home,'..','elsewhere'),path.join(home,'Projects'));
}

for(const exhaustive of [false,true])
test(`a Home rescan lists priority folders first and the same paths as one scan${exhaustive?' (exhaustive)':''}`,()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fe-priority-'))),home=path.join(dir,'home');
  try{
    tree(home);
    const env={...process.env,HOME:home,FE_DATA_DIR:path.join(dir,'data'),FE_CONFIG_DIR:path.join(dir,'config')};
    const extra='/Desktop/skip,Documents/mid/slash';
    execFileSync(process.execPath,[path.resolve('src/cli.ts'),'index',home,'--name','demo','--exclude',extra,...(exhaustive?['--exhaustive']:[])],{env,stdio:'pipe'});
    const lines=fs.readFileSync(path.join(dir,'data','index-demo.txt'),'utf8').split('\n').filter(Boolean);
    const flags=['--absolute-path','--color=never','--print0','--threads','2','--hidden',...(exhaustive?['--no-ignore']:[])];
    const excludes=[...(exhaustive?[]:BASE_EXCLUDES),...GG_SCAN_EXCLUDES,...extra.split(',')];
    const single=execFileSync(FD,[...flags,...excludes.flatMap(e=>['--exclude',e]),'',home],{env}).toString().split('\0').filter(Boolean);
    assert.equal(new Set(lines).size,lines.length,'no path twice');
    assert.deepEqual([...lines].sort(),[...single].sort());
    const at=(p:string)=>lines.indexOf(path.join(home,p));
    assert.equal(lines[0],path.join(home,'Desktop')+'/');
    assert.ok(at('Desktop/a.txt')<at('Documents/report.pdf'));
    assert.ok(at('Documents/report.pdf')<at('BASE/projects/app/main.ts'));
    assert.ok(at('BASE/projects/app/main.ts')<at('Music/song.mp3'));
    assert.ok(at('Music/song.mp3')<at('loose.txt'));
    assert.ok(lines.includes(path.join(home,'Projects')),'a symlinked root stays a link entry');
    assert.ok(!lines.some(l=>l.includes('photo.jpg'))||exhaustive,'a root ignored by its parent is not scanned');
    assert.ok(lines.includes(path.join(home,'Desktop/Documents/mid/slash/kept.txt')));
    if(exhaustive)assert.ok(at('loose.txt')<at('Library/Prefs/p.plist')&&at('Library/Mobile Documents/com~apple~CloudDocs/icloud.txt')<at('Music/song.mp3'));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},60000);
