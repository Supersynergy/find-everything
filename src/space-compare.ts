import {constants} from 'node:fs';
import fs from 'node:fs/promises';
const limit=12*1024*1024;
type Row={path:string;name:string;apparentBytes:number;allocatedBytes:number|null;omittedChildren?:number;children?:Row[]};
type Snapshot={version:1;mode:'tree';root:string;complete:boolean;tree:Row;policy:{hidden:boolean;crossDevice:boolean}};

function validate(r:unknown):r is Row {
  if(!r||typeof r!=='object')return false;
  const row=r as Row;
  return typeof row.path==='string'&&typeof row.name==='string'&&Number.isSafeInteger(row.apparentBytes)&&row.apparentBytes>=0&&
    (row.allocatedBytes===null||Number.isSafeInteger(row.allocatedBytes)&&row.allocatedBytes>=0)&&
    (row.omittedChildren===undefined||Number.isSafeInteger(row.omittedChildren)&&row.omittedChildren>=0);
}
async function read(p:string):Promise<Snapshot>{
  const f=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await f.stat();
    if(!stat.isFile()||stat.size>limit)throw Error('Expected a regular space-tree JSON file of at most 12 MiB');
    const data=Buffer.alloc(stat.size+1);
    let length=0;
    for(;;){
      if(length>=data.length)throw Error('Snapshot grew while reading');
      const {bytesRead}=await f.read(data,length,data.length-length,length);
      if(!bytesRead)break;
      length+=bytesRead;
    }
    if(length!==stat.size)throw Error('Snapshot changed while reading');
    const value=JSON.parse(data.subarray(0,length).toString('utf8'));
    if(value?.version!==1||value.mode!=='tree'||typeof value.root!=='string'||typeof value.complete!=='boolean'||
      typeof value.policy?.hidden!=='boolean'||typeof value.policy?.crossDevice!=='boolean'||
      !validate(value.tree)||value.tree.path!==value.root||
      (value.tree.children!==undefined&&(!Array.isArray(value.tree.children)||value.tree.children.length>1000||!value.tree.children.every(validate))))
      throw Error('Expected a JSON report from fe space tree');
    return value;
  }finally{await f.close();}
}
const delta=(after:number|null,before:number|null)=>before===null||after===null?null:after-before;
export async function compareSpace(a:string,b:string){
  const before=await read(a),after=await read(b);
  if(before.root!==after.root)throw Error('Compare snapshots of the same root');
  if(before.policy.hidden!==after.policy.hidden||before.policy.crossDevice!==after.policy.crossDevice)throw Error('Compare snapshots with the same visibility and device policy');
  const old=new Map((before.tree.children??[]).map(c=>[c.path,c])),current=new Map((after.tree.children??[]).map(c=>[c.path,c]));
  const comparable=before.complete&&after.complete;
  const allChildren=(s:Snapshot)=>s.complete&&Array.isArray(s.tree.children)&&s.tree.omittedChildren===0;
  const entries=[...new Set([...old.keys(),...current.keys()])].sort().map(p=>{
    const x=old.get(p),y=current.get(p);
    const known=comparable&&(!!x||allChildren(before))&&(!!y||allChildren(after));
    const oldAllocated=x?x.allocatedBytes:0,newAllocated=y?y.allocatedBytes:0;
    return {path:p,before:x??null,after:y??null,status:!known?'unverified':!x?'added':!y?'removed':'measured',
      apparentDeltaBytes:known?(y?.apparentBytes??0)-(x?.apparentBytes??0):null,
      allocatedDeltaBytes:known?delta(newAllocated,oldAllocated):null};
  }).map(({before,after,...e})=>({...e,beforeBytes:before?.apparentBytes??null,afterBytes:after?.apparentBytes??null}));
  entries.sort((x,y)=>Math.abs(y.apparentDeltaBytes??0)-Math.abs(x.apparentDeltaBytes??0)||(x.path<y.path?-1:1));
  return {version:1,mode:'compare',root:after.root,complete:comparable,childrenComplete:allChildren(before)&&allChildren(after),
    apparentDeltaBytes:comparable?after.tree.apparentBytes-before.tree.apparentBytes:null,
    allocatedDeltaBytes:comparable?delta(after.tree.allocatedBytes,before.tree.allocatedBytes):null,entries};
}
