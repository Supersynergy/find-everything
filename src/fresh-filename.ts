import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import {compareSearchProperties,FD,HOME,scanExcludes,scopePaths,track,type EngineOpts,type ParsedQuery} from './engine';
import {queryMatcher} from './query-match';
import {relevanceScore} from './search-ranking';

// A standby snapshot may miss the wanted filename even when it has older
// matches. Verify only a small result set and only for a settled filename query.
export const FILENAME_COHORT_LIMIT=256;
const DISCOVERY_LIMIT=96,PAGE_LIFETIME_MS=5000;
type Props={path:string;size:number|null;mtime:number|null;dir:number|null};
type BasePage={paths:string[];properties?:Props[];snapshotId:string;warnings:string[];coverage:{matched:number|null;metadataUnknown:number|null;indexed?:number}};
declare const Bun:{Glob:new (pattern:string)=>{match(s:string):boolean}};

export function filenameNeedle(pq:ParsedQuery):string|undefined {
  if(pq.content!==undefined||pq.meaning!==undefined||pq.semantic||pq.mediaFilters.length||
    pq.sizeFilter||pq.dmFilter||pq.dcFilter||pq.favorites!==undefined||pq.wholeWord)return;
  const c=pq.constraints[0];
  const term=pq.fuzzy.length===1&&!pq.constraints.length?pq.fuzzy[0].replace(/^'/,''):
    !pq.fuzzy.length&&pq.constraints.length===1&&c.literal&&!c.negate&&!c.prefix&&c.field!=='folder'?c.literal:undefined;
  if(term&&/^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{1,90}\.[\p{L}0-9]{2,10}$/iu.test(term))return lower(term);
}
const clean=(p:string)=>p.replace(/\/$/,'')||'/';
const under=(p:string,root:string)=>p===root||p.startsWith(root==='/'?root:root+'/');
const lower=(s:string)=>s.normalize('NFC').toLowerCase();

function nulOutput(binary:string,args:string[],timeout:number):Promise<string[]> {
  return new Promise(resolve=>{
    try{
      track(execFile(binary,args,{timeout,maxBuffer:512*1024,killSignal:'SIGKILL',encoding:'utf8'},(_error,stdout)=>{
        // A timed-out scanner may end with a partial path. Discard it.
        const records=stdout.split('\0');
        records.pop();
        resolve(records.filter(path.isAbsolute).slice(0,DISCOVERY_LIMIT));
      }));
    }catch{resolve([]);}
  });
}

async function discover(index:string,opts:EngineOpts,needle:string,base:BasePage) {
  const roots=scopePaths(index,opts).map(clean), exclusions=scanExcludes(index,opts);
  const rules=exclusions.map(rule=>({
    stem:rule.replace(/^\//,'').replace(/\/$/,''),
    glob:rule.startsWith('/')?undefined:new Bun.Glob(rule),
  }));
  const allowed=(p:string)=>!under(p,path.join(HOME,'Library','CloudStorage'))&&roots.some(root=>{
    if(!under(p,root))return false;
    const rel=path.relative(root,p),parts=rel.split(path.sep);
    if(!opts.includeHidden&&parts.some(part=>part.startsWith('.')))return false;
    return !rules.some(r=>rel===r.stem||rel.startsWith(r.stem+'/')||r.glob&&(r.glob.match(rel)||parts.some(part=>r.glob!.match(part))));
  });
  const scoped=roots.filter(r=>r!=='/'&&r!==HOME&&allowed(r));
  const common=['Downloads','Desktop','Movies','Documents/Codex','Documents'].map(p=>path.join(HOME,p));
  const nearby=[...new Set([...scoped,...common.filter(allowed)])].filter(p=>fs.existsSync(p)).slice(0,8);
  const exactParents=new Set(base.paths.slice(0,12).map(p=>path.dirname(clean(p))).filter(allowed));
  const fd=(folders:string[],depth:number)=>folders.length?nulOutput(FD,[
    '--absolute-path','--color=never','--print0','--fixed-strings','--ignore-case','--threads','1',
    '--max-results',String(DISCOVERY_LIMIT),'--max-depth',String(depth),'-t','f',
    ...(opts.includeHidden?['--hidden']:[]),...(opts.includeIgnored?['--no-ignore']:[]),
    ...exclusions.flatMap(e=>['--exclude',e]),'--',needle,...folders,
  ],1200):Promise.resolve([]);
  // Never probe arbitrary deep parents when ignore traversal must decide
  // whether their ancestors are visible.
  const [spot,near,known]=await Promise.all([
    process.platform==='darwin'&&opts.includeIgnored?nulOutput('/usr/bin/mdfind',['-0',`kMDItemFSName == "*${needle}*"cd`],650):Promise.resolve([]),
    fd(nearby,4),opts.includeIgnored?fd([...exactParents].slice(0,12),1):Promise.resolve([]),
  ]);
  return [...new Set([...near,...known,...spot])].filter(allowed).slice(0,DISCOVERY_LIMIT);
}

type Checked={rows:Props[];added:number;digest:string;unknown:number};
const cohorts=new Map<string,{at:number;job:Promise<Checked>}>();
export async function verifiedFilenamePage(index:string,pq:ParsedQuery,opts:EngineOpts,base:BasePage,needle:string,limit:number,offset:number) {
  if(base.coverage.matched!==base.paths.length||base.paths.length>FILENAME_COHORT_LIMIT)return;
  const key=JSON.stringify([index,pq,opts,base.snapshotId]), now=Date.now(), prior=cohorts.get(key);
  let job=offset&&prior&&now-prior.at<PAGE_LIFETIME_MS?prior.job:undefined;
  if(!job){
    job=(async()=>{
      const original=new Map(base.paths.map(p=>[clean(p),p]));
      const saved=new Map((base.properties??[]).map(p=>[clean(p.path),p]));
      const matches=queryMatcher(pq), extra=await discover(index,opts,needle,base);
      const paths=[...new Set([...original.keys(),...extra.filter(p=>lower(path.basename(p)).includes(needle)&&matches(p))])];
      const rows:Props[]=[];let added=0,i=0;
      await Promise.all(Array.from({length:Math.min(4,paths.length)},async()=>{
        for(let j;(j=i++)<paths.length;){
          const p=paths[j], initial=original.get(p);
          try{
            const info=await fs.promises.stat(p);
            if(!initial&&!info.isFile())continue;
            rows.push({path:initial??p,size:info.size,mtime:info.mtimeMs,dir:Number(info.isDirectory())});
            if(!initial)added++;
          }catch(e){
            if(initial&&!['ENOENT','ENOTDIR'].includes(e.code))rows.push(saved.get(p)??{path:initial,size:null,mtime:null,dir:null});
          }
        }
      }));
      const relevance=pq.sort==='relevance'||(!pq.sort&&pq.smart);
      const boosts=new Map(pq.learned?.map(x=>[x.path,x.boost]));
      rows.sort((a,b)=>(relevance?relevanceScore(a.path,pq,boosts.get(a.path))-relevanceScore(b.path,pq,boosts.get(b.path)):0)
        ||compareSearchProperties(a,b,relevance?'name':pq.sort||'name'));
      const digest=createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0,20);
      return {rows,added,digest,unknown:rows.filter(r=>r.mtime===null||r.size===null).length};
    })();
    cohorts.delete(key);cohorts.set(key,{at:now,job});
    while(cohorts.size>8)cohorts.delete(cohorts.keys().next().value!);
  }
  const {rows,added,digest,unknown}=await job, page=rows.slice(offset,offset+limit);
  return {...base,paths:page.map(p=>p.path),properties:page,offset,nextOffset:offset+page.length<rows.length?offset+page.length:null,
    complete:false,snapshotId:base.snapshotId+':verified-filename:'+digest,engine:'verified-filename',
    coverage:{...base.coverage,matched:rows.length,metadataUnknown:unknown},
    warnings:[...base.warnings.filter(w=>!w.includes('unknown file properties')&&!w.startsWith('File properties are not indexed')),
      ...(unknown?[unknown+' matching paths still have unknown file properties.']:[]),
      ...(added?[added+' recent filename matches verified outside the current snapshot.']:[])]};
}
