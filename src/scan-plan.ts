import * as os from 'node:os';
import * as path from 'node:path';
import {spawnSync} from 'node:child_process';

/** Folders people search most, in scan order. A full rescan of `/` or Home lists
 * these first, so the lookup being prepared from that file answers for them early. */
export function priorityRoots(home=os.homedir()):string[] {
  return [
    path.join(home,'Desktop'),
    path.join(home,'Downloads'),
    path.join(home,'Documents'),
    path.join(home,'BASE','projects'),
    path.join(home,'Projects'),
    path.join(home,'Developer'),
    path.join(home,'Library','Mobile Documents','com~apple~CloudDocs'),
    path.join(home,'Pictures'),
    path.join(home,'Movies'),
    path.join(home,'Music'),
    path.join(home,'Applications'),
    '/Applications',
    home,
    path.join(home,'Library'),
  ];
}
/** The content folders alone, without Home and its Library. */
export function contentRoots(home=os.homedir()):string[] {
  const library=path.join(home,'Library');
  return priorityRoots(home).filter(r=>r!==home&&r!==library);
}

export type ScanPass={root:string;entry:boolean;excludes:string[]};
const GLOB=/[*?[\]{}\\]/;
const below=(child:string,parent:string)=>parent==='/'?child!=='/':child.startsWith(parent+'/');
// fd anchors a leading slash and a slash inside a pattern at the search root.
const anchored=(p:string)=>p.startsWith('/')||(!p.startsWith('**/')&&p.replace(/\/+$/,'').includes('/'));

/** Rebase one exclude pattern written for `base` to a pass rooted at `root`.
 * Returns null when it cannot apply there, 'excluded' when it removes the root
 * itself, and undefined when the rebased meaning is uncertain. */
export function rebaseExclude(pattern:string,base:string,root:string):string|null|'excluded'|undefined {
  if(root===base||!anchored(pattern))return pattern;
  const trailing=pattern.endsWith('/')?'/':'',relative=pattern.replace(/^\/+|\/+$/g,'');
  if(!relative)return undefined;
  const parts=relative.split('/'),meta=parts.findIndex(part=>GLOB.test(part));
  const literal=path.join(base,...(meta<0?parts:parts.slice(0,meta)));
  if(meta>=0){
    // A glob may match the root or an ancestor; only a literal prefix below the root is safe.
    const rest=parts.slice(meta).join('/')+trailing;
    if(literal===root)return '/'+rest;
    if(below(literal,root))return '/'+path.relative(root,literal)+'/'+rest;
    if(below(root,literal))return undefined;
    return null;
  }
  if(literal===root||below(root,literal))return 'excluded';
  if(below(literal,root))return '/'+path.relative(root,literal)+trailing;
  return null;
}

/** Split one scan of `base` into passes over `roots` (in order) and the rest.
 * The union of all passes lists exactly the paths of the single scan; each pass
 * excludes the priority roots nested inside it. `base` itself in `roots` marks
 * where the rest pass runs; otherwise it runs last. Undefined means: scan once. */
export function passPlan(base:string,roots:string[],excludes:string[]):ScanPass[]|undefined {
  const chosen:string[]=[];
  for(const root of roots){
    if(root!==base&&!below(root,base))continue;
    if(GLOB.test(root)||chosen.includes(root))continue;
    if(root!==base){
      const rebased=excludes.map(e=>rebaseExclude(e,base,root));
      if(rebased.includes(undefined))return undefined;
      if(rebased.includes('excluded'))continue;
    }
    chosen.push(root);
  }
  if(!chosen.some(r=>r!==base))return undefined;
  if(!chosen.includes(base))chosen.push(base);
  return chosen.map(root=>{
    const own=root===base?excludes:excludes.map(e=>rebaseExclude(e,base,root)).filter((e):e is string=>typeof e==='string'&&e!=='excluded');
    const inside=chosen.filter(r=>r!==root&&below(r,root));
    const nested=inside.filter(r=>!inside.some(q=>below(r,q))).map(r=>'/'+path.relative(root,r));
    return {root,entry:root!==base,excludes:[...own,...nested]};
  });
}

/** Keep only roots that one scan of `base` would enter as real folders: each step
 * from `base` down must be listed by fd as a directory (not a symlink), with the
 * same hidden, ignore-file and exclude rules. Exact names, so case must match. */
export function visibleRoots(fd:string,flags:string[],base:string,roots:string[],excludes:string[]):string[] {
  const listings=new Map<string,Set<string>|undefined>();
  const list=(dir:string)=>{
    if(listings.has(dir))return listings.get(dir);
    const rebased=excludes.map(e=>rebaseExclude(e,base,dir));
    let entries:Set<string>|undefined;
    if(!rebased.includes(undefined)&&!rebased.includes('excluded')){
      const args=[...flags,'--max-depth','1',...rebased.filter((e):e is string=>typeof e==='string').flatMap(e=>['--exclude',e]),'',dir];
      const run=spawnSync(fd,args,{encoding:'utf8',maxBuffer:64*1024**2,timeout:20000});
      // Unreadable entries make fd exit non-zero; what it did list is still exact.
      if(!run.error&&run.status!==null&&run.stdout)entries=new Set(run.stdout.split('\0').filter(Boolean));
    }
    listings.set(dir,entries);return entries;
  };
  return roots.filter(root=>{
    if(root===base)return true;
    if(!below(root,base))return false;
    let parent=base;
    for(const part of path.relative(base,root).split('/')){
      const child=path.join(parent,part);
      if(!list(parent)?.has(child+'/'))return false;
      parent=child;
    }
    return true;
  });
}
