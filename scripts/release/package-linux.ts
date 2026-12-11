// Linux release: `bun run package-linux`. Needs Bun and nFPM (NFPM=/path/to/nfpm overrides PATH).
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';

const root=path.resolve(import.meta.dir,'../..');
const version=(JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')) as {version:string}).version;
assert.match(version,/^\d+\.\d+\.\d+$/);
const out=path.join(root,'release-artifacts/linux'),work=path.join(root,'release-artifacts/linux-build');
const run=(command:string,args:string[],env:Record<string,string>={})=>
  execFileSync(command,args,{cwd:root,encoding:'utf8',timeout:600000,maxBuffer:4*1024**2,env:{...process.env,...env}});
const nfpm=process.env.NFPM||'nfpm';
// Package timestamps follow the commit, not the build machine's clock.
const SOURCE_DATE_EPOCH=process.env.SOURCE_DATE_EPOCH||run('git',['log','-1','--format=%ct']).trim();

for(const dir of [out,work]){fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});}

const completions=Object.fromEntries(['bash','zsh','fish'].map(shell=>{
  let text=run(process.execPath,['src/cli.ts','completions',shell]);
  // An autoloaded zsh completion file has to call its function instead of registering it.
  if(shell==='zsh')text=text.replace('compdef _fe fe\n','_fe "$@"\n');
  const file=path.join(work,`completion.${shell}`);fs.writeFileSync(file,text,{mode:0o644});
  return [shell,file];
})) as Record<'bash'|'zsh'|'fish',string>;

const docs=['LICENSE','THIRD-PARTY-NOTICES.md','docs/release/BUN-LICENSE.md','docs/LINUX.md'];
const targets=[
  {bun:'bun-linux-x64-baseline',arch:'amd64',label:'x86_64'},
  {bun:'bun-linux-arm64',arch:'arm64',label:'aarch64'},
  {bun:'bun-linux-x64-baseline-musl',arch:'amd64',label:'x86_64-musl'},
  {bun:'bun-linux-arm64-musl',arch:'arm64',label:'aarch64-musl'},
];

const dependencies={
  deb:{depends:['fd-find','ripgrep','fzf'],recommends:['xdg-utils','poppler-utils','ffmpeg','tesseract-ocr','unrtf','antiword']},
  rpm:{depends:['fd-find','ripgrep','fzf'],recommends:['xdg-utils','poppler-utils','ffmpeg-free','tesseract','unrtf','antiword']},
  apk:{depends:['fd','ripgrep','fzf','libgcc','libstdc++']},
  archlinux:{depends:['fd','ripgrep','fzf']},
};

for(const target of targets){
  const stage=path.join(work,target.label),binary=path.join(stage,'fe');
  fs.mkdirSync(stage);
  // Never load .env or bunfig.toml from whatever folder the user happens to search in.
  run(process.execPath,['build','--compile',`--target=${target.bun}`,'--no-compile-autoload-dotenv','--no-compile-autoload-bunfig','./src/cli.ts','--outfile',binary]);
  fs.chmodSync(binary,0o755);

  const bundle=`find-everything-${version}-linux-${target.label}`,tree=path.join(stage,bundle);
  fs.mkdirSync(path.join(tree,'completions'),{recursive:true});
  fs.copyFileSync(binary,path.join(tree,'fe'));fs.chmodSync(path.join(tree,'fe'),0o755);
  for(const doc of docs)fs.copyFileSync(path.join(root,doc),path.join(tree,path.basename(doc)));
  for(const [shell,file] of Object.entries(completions))fs.copyFileSync(file,path.join(tree,'completions',`fe.${shell}`));
  // COPYFILE_DISABLE keeps macOS metadata files out of the archive.
  run('tar',['--uid','0','--gid','0','--uname','root','--gname','root','-C',stage,'-czf',path.join(out,`${bundle}.tar.gz`),bundle],{COPYFILE_DISABLE:'1'});

  const formats=target.label.endsWith('musl')?['apk'] as const
    :target.arch==='amd64'?['deb','rpm','archlinux'] as const:['deb','rpm'] as const;
  for(const format of formats){
    const zsh=format==='deb'?'/usr/share/zsh/vendor-completions/_fe':'/usr/share/zsh/site-functions/_fe';
    const entry=(src:string,dst:string,mode=0o644)=>({src,dst,file_info:{mode}});
    const config={
      name:'find-everything',arch:target.arch,platform:'linux',version,release:'1',
      maintainer:'SuperSynergy <noreply@github.com>',vendor:'SuperSynergy',license:'MIT',
      homepage:'https://github.com/Supersynergy/find-everything',section:'utils',priority:'optional',
      description:'Local-first file search: persistent index, JSON CLI, local API and MCP server.',
      ...dependencies[format],
      contents:[
        entry(binary,'/usr/bin/fe',0o755),
        entry(completions.bash,'/usr/share/bash-completion/completions/fe'),
        entry(completions.zsh,zsh),
        entry(completions.fish,'/usr/share/fish/vendor_completions.d/fe.fish'),
        ...docs.map(doc=>entry(path.join(root,doc),`/usr/share/doc/find-everything/${path.basename(doc)}`)),
        // Sources of the optional sound search; `fe semantic setup` installs their dependencies per user.
        ...['worker.mjs','package.json','bun.lock','setup.sh'].map(f=>entry(path.join(root,'runtime',f),`/usr/share/find-everything/runtime/${f}`)),
        // Minimal images strip /usr/share/doc, so the license also goes where each distro keeps it.
        entry(path.join(root,'LICENSE'),format==='deb'?'/usr/share/doc/find-everything/copyright':'/usr/share/licenses/find-everything/LICENSE'),
      ],
    };
    const file=path.join(stage,`nfpm-${format}.json`);fs.writeFileSync(file,JSON.stringify(config,null,2));
    run(nfpm,['package','--config',file,'--packager',format,'--target',out+'/'],{SOURCE_DATE_EPOCH});
  }
}

const sums=fs.readdirSync(out).sort().map(name=>`${createHash('sha256').update(fs.readFileSync(path.join(out,name))).digest('hex')}  ${name}`);
fs.writeFileSync(path.join(out,'SHA256SUMS-linux.txt'),sums.join('\n')+'\n');
console.log(sums.join('\n'));
