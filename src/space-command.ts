import {scanSpace,spaceBytes,volumeInfo,type Entry,type ScanOptions} from './space-scan';
import {compareSpace} from './space-compare';
import {analyzeIndexedSpace,type IndexedAnalyzeOptions} from './space-indexed';

const topics={
  analyze:'Instant index-backed storage dashboard: folders, largest, bloat/caches, verified duplicates, categories & stale files.',
  compare:'Compare two JSON tree reports of the same folder; no new scan.',
  tree:'Summarize a folder as a size-sorted tree. Depth affects display only.',
  top:'List the largest files (or folders with --type directory).',
  find:'Find paths by name, extension, type and size without an index.',
  extensions:'Group files and their sizes by extension.',
  duplicates:'Compare regular files of the same size by SHA-256. Explicit content reads; never deletes.',
  volume:'Report total, used, free and available bytes on the selected volume.',
} as const;
type Mode=keyof typeof topics;
export const spaceModes=Object.keys(topics);
const isMode=(m:string):m is Mode=>Object.hasOwn(topics,m);
export function spaceHelp(topic?:string) {
  if(topic==='compare')return 'Usage: fe space compare BEFORE.json AFTER.json [--json]\nCompares saved totals and direct children without scanning. Hidden children are not inferred as deleted.';
  if(topic&&!isMode(topic))throw Error('Unknown space command: '+topic);
  return `Usage: fe space ${topic??'<command>'} PATH [options]
${topic?'\n'+topics[topic as Mode]+'\n':'\n'+spaceModes.map(m=>'  '+m.padEnd(12)+topics[m as Mode]).join('\n')+'\n'}
  --metric allocated|apparent  sort/display by allocated blocks (default) or logical size
  --depth 0–12                 tree levels shown (default 3)
  --limit 1–1000               entries per folder or result list (default 25)
  --max-entries 1–500000       directory-entry budget (default 100000)
  --seconds 1–120              cooperative deadline (default 15)
  --min-size SIZE, --max-size SIZE    e.g. 20MiB; applies to selected metric
  --name TEXT                  case-insensitive basename match (find/top)
  --ext EXT[,EXT]              repeatable extension filter
  --type file|directory|any    result type (top defaults to file)
  --read-budget SIZE           duplicates only (default 64MiB, max 2GiB)
  --no-hidden                  omit hidden names (default: include)
  --cross-device               explicitly traverse other mount devices
  --json                       machine-readable output
  -0, --null                   NUL-separated top/find paths
  --                           end options, e.g. fe space tree -- -folder

Examples:
  fe space tree "$HOME/Downloads" --depth 2
  fe space top /srv --min-size 100MiB --json
  fe space find /srv --ext mp4,mov --name export --null
  fe space duplicates ~/Movies --min-size 5MiB --read-budget 200MiB
  fe space volume /srv --json
  fe space compare before.json after.json

Counts are for the measured scope, not a promise of reclaimable space.
Symlinks are not followed, hard-link allocation is counted once per scan,
and shared APFS/Btrfs extents, snapshots and reserved space may differ from
these sums. Exclusions and unfinished work are reported; there are no writes,
automatic scans or deletions. Only duplicates reads file contents.
`;
}

export function parseSpaceSize(raw:string):number {
  const pieces=/^(\d+(?:\.\d+)?)(b|[kmgt]i?b?)?$/i.exec(raw);
  if(!pieces)throw Error('Invalid size: '+raw+' (example: 20MiB)');
  const unit=pieces[2]?.toLowerCase()??'b',level='kmgt'.indexOf(unit[0])+1;
  const scale=unit==='b'?1:unit.endsWith('b')&&!unit.includes('i')?1000**level:1024**level;
  const size=Math.ceil(Number(pieces[1])*scale);
  if(!Number.isSafeInteger(size))throw Error('Size exceeds the supported range');
  return size;
}
function integer(raw:string,label:string,min:number,max:number) {
  if(!/^\d+$/.test(raw)||Number(raw)<min||Number(raw)>max)throw Error(label+' must be an integer from '+min+' to '+max);
  return Number(raw);
}
const safe=(value:string)=>/[\x00-\x1f\x7f-\x9f]/.test(value)?JSON.stringify(value):value;
function bytes(n:number){
  if(n<1024)return n+' B';
  let value=n,level=0;
  do{value/=1024;level++;}while(value>=1024&&level<4);
  return value.toFixed(value>=100?0:1)+' '+['B','KiB','MiB','GiB','TiB'][level];
}
export async function runSpace(argv:string[],write:(text:string)=>void=console.log){
  const [topic,...args]=argv;
  if(!topic||topic==='help'||topic==='--help'||topic==='-h'){write(spaceHelp(topic==='help'?args[0]:undefined));return;}
  if(!isMode(topic))throw Error('Unknown space command: '+topic+'; use fe help space');
  if(args.length===1&&['-h','--help'].includes(args[0])){write(spaceHelp(topic));return;}
  if(topic==='analyze'){
    let targetRoot:string|undefined,scope:string|undefined,json=false;
    let mode:IndexedAnalyzeOptions['mode']='overview';
    let minDupBytes:number|undefined,readBudgetBytes:number|undefined,staleDays:number|undefined;
    for(let i=0;i<args.length;i++){
      const a=args[i];
      if(!a.startsWith('-')){if(targetRoot!==undefined)throw Error('Supply exactly one folder');targetRoot=a;continue;}
      const val=()=>{const v=args[++i];if(v===undefined||v.startsWith('--'))throw Error('Missing value for '+a);return v;};
      if(a==='--json')json=true;
      else if(a==='--scope'||a==='--index')scope=val();
      else if(a==='--mode'){const v=val();if(!['overview','folders','largest','bloat','duplicates','types','stale'].includes(v))throw Error('Invalid analyze mode');mode=v as IndexedAnalyzeOptions['mode'];}
      else if(a==='--min-size')minDupBytes=parseSpaceSize(val());
      else if(a==='--read-budget')readBudgetBytes=parseSpaceSize(val());
      else if(a==='--stale-days')staleDays=integer(val(),a,1,3650);
      else throw Error('Unknown space analyze option: '+a);
    }
    if(!targetRoot)throw Error('Supply an explicit path; e.g. fe space analyze ~ --json');
    const report=await analyzeIndexedSpace(targetRoot,{scope,mode,minDupBytes,readBudgetBytes,staleDays});
    if(json){write(JSON.stringify(report));return;}
    write([
      `Storage Analysis (${report.indexName} index · ${report.elapsedMs} ms): ${safe(report.root)}`,
      `Total: ${bytes(report.summary.totalBytes)} · Bloat/Caches: ${bytes(report.summary.bloatBytes)} · Verified Duplicates: ${bytes(report.summary.duplicateWasteBytes)} (${report.summary.duplicateGroups} groups) · Stale (>${report.staleDays}d): ${bytes(report.summary.staleBytes)}`,
      '',
      'Top Folders:',
      ...report.folders.slice(0,12).map(f=>`  ${bytes(f.bytes).padStart(9)}  ${(f.share*100).toFixed(1).padStart(5)}%  ${safe(f.name)}${f.isDir?'/':''}`),
      ...(report.bloat.length?['','Reclaimable Bloat & Caches:',...report.bloat.slice(0,10).map(b=>`  ${bytes(b.bytes).padStart(9)}  [${b.safety}]  ${safe(b.title)}  (${safe(b.path)})`)]:[]),
    ].join('\n'));
    return;
  }
  if(topic==='compare'){
    const paths=args.filter(a=>a!=='--json');
    if(paths.length!==2||paths.some(a=>a.startsWith('-')))throw Error(spaceHelp('compare'));
    const result=await compareSpace(paths[0],paths[1]);
    if(args.includes('--json')){write(JSON.stringify(result));return;}
    const change=(n:number|null)=>n===null?'unknown':(n>=0?'+':'−')+bytes(Math.abs(n));
    write([`Folder: ${safe(result.root)} · ${change(result.apparentDeltaBytes)} logical · ${change(result.allocatedDeltaBytes)} allocated`,
      ...result.entries.slice(0,100).map(e=>`${change(e.apparentDeltaBytes)}	${safe(e.path)}	${e.status}`)].join('\n'));
    if(!result.childrenComplete)console.error('fe: some child paths were not visible in both reports');
    return;
  }
  const opts:ScanOptions={mode:topic==='volume'?'tree':topic,metric:'allocated',depth:3,limit:25,maxEntries:100000,seconds:15,hidden:true,crossDevice:false,readBudget:64*1024*1024};
  let root:string|undefined,json=false,nul=false,literal=false;
  for(let i=0;i<args.length;i++){
    const a=args[i];
    if(a==='--'&&!literal){literal=true;continue;}
    if(literal||!a.startsWith('-')){
      if(root!==undefined)throw Error('Supply exactly one folder or file');
      if(a.includes('\0')||!a.length)throw Error('Invalid path');
      root=a;continue;
    }
    const value=()=>{const v=args[++i];if(v===undefined||v.startsWith('--')||v.includes('\0'))throw Error('Missing value for '+a);return v;};
    if(topic==='volume'&&!['--json','--help','-h'].includes(a))throw Error('Volume supports --json only');
    switch(a){
      case '--help':case '-h':write(spaceHelp(topic));return;
      case '--json':json=true;break;
      case '--null':case '-0':nul=true;break;
      case '--no-hidden':opts.hidden=false;break;
      case '--cross-device':opts.crossDevice=true;break;
      case '--metric':{const v=value();if(v!=='allocated'&&v!=='apparent')throw Error('Metric must be allocated or apparent');opts.metric=v;break;}
      case '--limit':case '-n':opts.limit=integer(value(),a,1,1000);break;
      case '--depth':opts.depth=integer(value(),a,0,12);break;
      case '--max-entries':opts.maxEntries=integer(value(),a,1,500000);break;
      case '--seconds':opts.seconds=integer(value(),a,1,120);break;
      case '--min-size':opts.minSize=parseSpaceSize(value());break;
      case '--max-size':opts.maxSize=parseSpaceSize(value());break;
      case '--read-budget':opts.readBudget=parseSpaceSize(value());break;
      case '--name':opts.name=value().normalize('NFC').toLowerCase();break;
      case '--ext':{
        const ext=value().split(',').map(x=>x.trim().replace(/^\./,'').toLowerCase());
        if(ext.some(x=>!/^[\w+-]{1,30}$/.test(x)))throw Error('Invalid extension');
        opts.extensions=[...new Set([...(opts.extensions??[]),...ext])];break;
      }
      case '--type':{const v=value();if(v!=='file'&&v!=='directory'&&v!=='any')throw Error('Type must be file, directory or any');opts.type=v;break;}
      default:throw Error('Unknown space option: '+a);
    }
  }
  if(!root)throw Error('Supply an explicit path; use fe help space');
  if(nul&&(json||!['top','find'].includes(topic)))throw Error('--null is for top/find and cannot be combined with --json');
  if(opts.minSize!==undefined&&opts.maxSize!==undefined&&opts.minSize>opts.maxSize)throw Error('Minimum size exceeds maximum');
  if(opts.readBudget>2*1024**3)throw Error('Read budget exceeds 2GiB');
  if(topic==='tree'&&[opts.name,opts.extensions,opts.minSize,opts.maxSize,opts.type].some(x=>x!==undefined))throw Error('Use top or find to filter measured paths');
  if((topic==='duplicates'||topic==='extensions')&&opts.type==='directory')throw Error('This command groups files, not directories');
  if(topic==='volume'){
    const v=await volumeInfo(root);
    write(json?JSON.stringify(v):`${safe(v.path)}  ${bytes(v.usedBytes)} used · ${bytes(v.availableBytes)} available · ${bytes(v.totalBytes)} total`);
    return;
  }
  const r=await scanSpace(root,opts);
  if(json){write(JSON.stringify(r));return;}
  if(!r.complete)console.error('fe: partial measurement ('+(r.stopReason||r.duplicateReason||'unreadable or changing paths')+'); counts are lower bounds');
  if(nul){for(const row of r.rows)process.stdout.write(row.path+'\0');return;}
  const show=(e:Pick<Entry,'apparentBytes'|'allocatedBytes'>)=>bytes(spaceBytes(e,opts.metric))+(opts.metric==='allocated'&&e.allocatedBytes===null?' logical':'');
  if(topic==='tree'){
    const lines:string[]=[];
    function print(e:Entry,prefix:string,last:boolean,first=false){
      lines.push(prefix+(first?'':last?'└── ':'├── ')+show(e)+'  '+safe(first?e.path:e.name)+(e.kind==='directory'?'/':'')+(e.partial?' [partial]':''));
      const list=e.children??[],branch=prefix+(first?'':last?'    ':'│   ');
      list.forEach((c,i)=>print(c,branch,i===list.length-1&&!e.omittedChildren));
      if(e.omittedChildren)lines.push(branch+'└── '+e.omittedChildren+' more (included in size)');
    }
    print(r.tree,'',true,true);write(lines.join('\n'));
  }else if(topic==='extensions'){
    write(r.extensions.map(x=>`${show(x)}\t${x.files}\t${x.extension||'(no extension)'}`).join('\n'));
  }else if(topic==='duplicates'){
    write(r.duplicates.map(x=>`${x.copies} copies · ${bytes(x.apparentDuplicateBytes)} duplicate logical bytes\n${x.paths.map(p=>'  '+safe(p)).join('\n')}`).join('\n'));
  }else write(r.rows.map(x=>`${show(x)}\t${safe(x.path)}`).join('\n'));
  console.error(`fe: ${r.visited} entries · ${r.elapsedMs} ms · ${opts.metric} size`);
}
