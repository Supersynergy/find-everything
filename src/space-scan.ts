import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import type {Stats} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Metric='allocated'|'apparent';
export type SpaceKind='file'|'directory'|'symlink'|'special';
export type Entry={
  path:string;name:string;kind:SpaceKind;apparentBytes:number;allocatedBytes:number|null;
  files:number;directories:number;links:number;mtimeMs:number;partial:boolean;hardlink?:boolean;
  children?:Entry[];omittedChildren?:number;
};
export type ScanOptions={
  mode:'tree'|'top'|'find'|'extensions'|'duplicates';metric:Metric;limit:number;depth:number;
  maxEntries:number;seconds:number;minSize?:number;maxSize?:number;type?:'file'|'directory'|'any';
  name?:string;extensions?:string[];hidden:boolean;crossDevice:boolean;readBudget:number;
};
type IndexedFile={entry:Entry;dev:number;ino:number;size:number;mtimeMs:number;ctimeMs:number};
type Duplicate={size:number;copies:number;apparentDuplicateBytes:number;paths:string[]};
export const spaceBytes=(e:Pick<Entry,'apparentBytes'|'allocatedBytes'>,m:Metric)=>
  m==='allocated'?(e.allocatedBytes??e.apparentBytes):e.apparentBytes;
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;

class Best<T>{
  private heap:T[]=[];
  constructor(readonly limit:number,readonly compare:(a:T,b:T)=>number){}
  add(x:T){
    const h=this.heap,c=this.compare;
    if(h.length<this.limit){
      let i=h.push(x)-1;
      while(i){const p=(i-1)>>1;if(c(h[i],h[p])<=0)break;[h[i],h[p]]=[h[p],h[i]];i=p;}
      return;
    }
    if(c(x,h[0])>=0)return;
    h[0]=x;
    for(let i=0;;){let child=2*i+1;if(child>=h.length)break;
      if(child+1<h.length&&c(h[child+1],h[child])>0)child++;
      if(c(h[child],h[i])<=0)break;[h[i],h[child]]=[h[child],h[i]];i=child;
    }
  }
  sorted(){return this.heap.sort(this.compare);}
}

const beneath=(p:string,root:string)=>p===root||p.startsWith(root.endsWith(path.sep)?root:root+path.sep);
const cloudRoots=['Library/CloudStorage','Library/Mobile Documents'].map(p=>path.join(os.homedir(),p));
const linuxVirtual=['/proc','/sys','/dev','/run'];
const kind=(st:Stats):SpaceKind=>st.isDirectory()?'directory':st.isFile()?'file':st.isSymbolicLink()?'symlink':'special';
const regular=(p:string)=>!cloudRoots.some(root=>beneath(p,root))&&(process.platform!=='linux'||!linuxVirtual.some(root=>beneath(p,root)));
const extOf=(p:string)=>path.extname(p).slice(1).toLowerCase();
const same=(a:Stats,b:IndexedFile)=>a.isFile()&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;

export async function volumeInfo(root:string){
  const p=path.resolve(root),st=await fs.statfs(p);
  return {path:p,totalBytes:st.blocks*st.bsize,freeBytes:st.bfree*st.bsize,
    availableBytes:st.bavail*st.bsize,usedBytes:(st.blocks-st.bfree)*st.bsize};
}

/** All work is explicit and ephemeral. No index, temp file or content reads
 * except when the caller specifically chooses the duplicates subcommand. */
export async function scanSpace(input:string,opts:ScanOptions,signal?:AbortSignal){
  const root=path.resolve(input),began=performance.now(),deadline=began+opts.seconds*1000;
  if(!regular(root))throw Error('Cloud-provider and virtual filesystem roots are excluded');
  const rootStat=await fs.lstat(root);
  if(!rootStat.isFile()&&!rootStat.isDirectory())throw Error('Choose a real folder or regular file, not a symbolic link or special file');
  // A symlink in the user-selected root may otherwise lead to an excluded tree.
  // Use its canonical path for containment but retain the normal display path.
  const real=await fs.realpath(root);
  if(!regular(real))throw Error('Resolved root is in an excluded filesystem');
  const compare=(a:Entry,b:Entry)=>spaceBytes(b,opts.metric)-spaceBytes(a,opts.metric)||order(a.path,b.path);
  const best=new Best<Entry>(opts.limit,compare),seenLinks=new Set<string>();
  const byExt=new Map<string,{extension:string;files:number;apparentBytes:number;allocatedBytes:number|null}>();
  const dupFiles:IndexedFile[]=[];
  let omittedDuplicateCandidates=0;
  const skips={hidden:0,device:0,virtualOrCloud:0,unreadable:0,vanished:0,otherExtensions:0};
  const examples:{path:string;code:string}[]=[];
  let visited=0,matched=0,stopReason:null|'deadline'|'entry-limit'|'cancelled'=null;
  function stop(){
    if(!stopReason){
      if(signal?.aborted)stopReason='cancelled';
      else if(performance.now()>=deadline)stopReason='deadline';
    }
    return !!stopReason;
  }
  function trouble(p:string,e:unknown){
    const code=(e as NodeJS.ErrnoException)?.code??'IO';
    if(code==='ENOENT'||code==='ENOTDIR')skips.vanished++;else skips.unreadable++;
    if(examples.length<12)examples.push({path:p,code});
  }
  function include(e:Entry){
    if(e.kind!=='file'&&e.kind!=='directory')return false;
    const type=opts.type??(opts.mode==='top'?'file':'any');
    if(type==='directory'&&e.kind!=='directory'||type==='file'&&e.kind!=='file')return false;
    if(opts.name&&!e.name.normalize('NFC').toLowerCase().includes(opts.name))return false;
    if(opts.extensions?.length&&(e.kind!=='file'||!opts.extensions.includes(extOf(e.name))))return false;
    const size=spaceBytes(e,opts.metric);
    return size>=(opts.minSize??0)&&size<=(opts.maxSize??Infinity);
  }
  async function walk(p:string,st:Stats,level:number,quota:number):Promise<Entry>{
    visited++;
    const type=kind(st),hardlink=type==='file'&&st.nlink>1,key=hardlink?`${st.dev}:${st.ino}`:'';
    const accounted=!hardlink||!seenLinks.has(key);
    if(hardlink)seenLinks.add(key);
    const allocated=Number.isSafeInteger(st.blocks)&&st.blocks>=0?st.blocks*512:null;
    const e:Entry={path:p,name:path.basename(p)||p,kind:type,apparentBytes:accounted?st.size:0,allocatedBytes:accounted?allocated:0,
      mtimeMs:st.mtimeMs,files:Number(type==='file'),directories:Number(type==='directory'),links:Number(type==='symlink'),
      partial:false,...(hardlink?{hardlink:true}:{})};
    if(type==='directory'&&!stop()){
      const shown=opts.mode==='tree'&&level<opts.depth?Math.min(quota-1,opts.limit):0;
      const list=shown>0?new Best<Entry>(shown,compare):undefined;
      const childQuota=shown>0?Math.floor((quota-1)/shown):1;
      let immediate=0,dir:Awaited<ReturnType<typeof fs.opendir>>|undefined;
      try{
        const expected=path.join(real,path.relative(root,p));
        if(await fs.realpath(p)!==expected)throw Object.assign(Error('Directory moved or became a link'),{code:'CHANGED'});
        dir=await fs.opendir(p);
        for(;;){
          if(stop()){e.partial=true;break;}
          const child=await dir.read();if(!child)break;
          const cp=path.join(p,child.name);
          // All entries, even exclusions, count toward the traversal budget.
          if(visited>=opts.maxEntries){stopReason='entry-limit';e.partial=true;break;}
          if(!opts.hidden&&child.name.startsWith('.')){visited++;skips.hidden++;continue;}
          if(!regular(level===0&&real!==root?path.join(real,child.name):cp)){visited++;skips.virtualOrCloud++;continue;}
          let info:Stats;
          try{info=await fs.lstat(cp);}catch(error){visited++;trouble(cp,error);e.partial=true;continue;}
          if(!opts.crossDevice&&info.dev!==rootStat.dev){visited++;skips.device++;continue;}
          const ch=await walk(cp,info,level+1,childQuota);
          immediate++;
          e.files+=ch.files;e.directories+=ch.directories;e.links+=ch.links;
          e.apparentBytes+=ch.apparentBytes;
          e.allocatedBytes=e.allocatedBytes===null||ch.allocatedBytes===null?null:e.allocatedBytes+ch.allocatedBytes;
          e.partial||=ch.partial;
          list?.add(ch);
        }
      }catch(error){trouble(p,error);e.partial=true;}
      finally{if(dir)await dir.close().catch(()=>undefined);}
      if(list){e.children=list.sorted();e.omittedChildren=immediate-e.children.length;}
    }else if(type==='directory'){e.partial=true;}
    if((opts.mode==='top'||opts.mode==='find')&&(level>0||type!=='directory')&&include(e)){matched++;best.add(e);}
    if(type==='file'&&opts.mode==='extensions'&&include(e)){
      matched++;
      const ext=extOf(p);
      let row=byExt.get(ext);
      if(!row&&byExt.size>=2048){skips.otherExtensions++;row=byExt.get('(other)');}
      if(!row){
        const group=byExt.size>=2048?'(other)':ext;
        row={extension:group,files:0,apparentBytes:0,allocatedBytes:0};byExt.set(group,row);
      }
      row.apparentBytes+=e.apparentBytes;row.files++;
      row.allocatedBytes=row.allocatedBytes===null||e.allocatedBytes===null?null:row.allocatedBytes+e.allocatedBytes;
    }
    // Only distinct inodes count as copies. Never hash empty/special/symlink files.
    if(type==='file'&&opts.mode==='duplicates'&&accounted&&st.size>=Math.max(1,opts.minSize??1048576)&&include(e)){
      if(dupFiles.length<100000)dupFiles.push({entry:e,dev:st.dev,ino:st.ino,size:st.size,mtimeMs:st.mtimeMs,ctimeMs:st.ctimeMs});
      else omittedDuplicateCandidates++;
    }
    return e;
  }
  const tree=await walk(root,rootStat,0,5000);
  let readBytes=0,unverified=omittedDuplicateCandidates;
  let duplicateReason:null|'read-budget'|'deadline'|'cancelled'|'entry-limit'|'candidate-limit'=omittedDuplicateCandidates?'candidate-limit':null;
  const duplicates:Duplicate[]=[];
  if(opts.mode==='duplicates'){
    const sizes=new Map<number,IndexedFile[]>();
    for(const file of dupFiles){const group=sizes.get(file.size)??[];group.push(file);sizes.set(file.size,group);}
    const buffer=Buffer.allocUnsafe(128*1024);
    for(const [size,group] of [...sizes.entries()].sort((a,b)=>a[0]-b[0])){
      if(group.length<2)continue;
      const hashes=new Map<string,string[]>();
      for(const file of group){
        if(stop()){unverified++;duplicateReason=stopReason;continue;}
        if(readBytes+size>opts.readBudget){unverified++;duplicateReason='read-budget';continue;}
        let fd:Awaited<ReturnType<typeof fs.open>>|undefined;
        try{
          const p=file.entry.path;
          if(await fs.realpath(p)!==path.join(real,path.relative(root,p)))throw Error('Path changed');
          fd=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
          if(!same(await fd.stat(),file))throw Error('File changed');
          const digest=createHash('sha256');
          let n=0;
          while(n<size){
            if(stop())break;
            const {bytesRead}=await fd.read(buffer,0,Math.min(size-n,buffer.length),n);
            if(!bytesRead)break;
            readBytes+=bytesRead;n+=bytesRead;digest.update(buffer.subarray(0,bytesRead));
          }
          if(n!==size||!same(await fd.stat(),file))throw Error('File changed or reading was stopped');
          const hash=digest.digest('hex'),hits=hashes.get(hash)??[];hits.push(file.entry.path);hashes.set(hash,hits);
        }catch{unverified++;}
        finally{await fd?.close().catch(()=>undefined);}
      }
      for(const paths of hashes.values())if(paths.length>1)duplicates.push({size,copies:paths.length,apparentDuplicateBytes:size*(paths.length-1),paths:paths.sort(order)});
    }
    duplicates.sort((a,b)=>b.apparentDuplicateBytes-a.apparentDuplicateBytes||order(a.paths[0],b.paths[0]));
    matched=duplicates.length;
  }
  const ext=[...byExt.values()].sort((a,b)=>spaceBytes(b,opts.metric)-spaceBytes(a,opts.metric)||order(a.extension,b.extension));
  return {version:1,mode:opts.mode,metric:opts.metric,root,tree,visited,matched,policy:{hidden:opts.hidden,crossDevice:opts.crossDevice},
    complete:!tree.partial&&!stopReason&&!duplicateReason&&!unverified,stopReason,skips,examples,elapsedMs:Math.round(performance.now()-began),
    rows:best.sorted(),extensions:ext.slice(0,opts.limit),extensionGroups:ext.length,
    duplicates:duplicates.slice(0,opts.limit),duplicateGroups:duplicates.length,readBytes,unverified,duplicateReason};
}
