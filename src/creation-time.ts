// Darwin's returned-attributes mask distinguishes missing birthtime from a real timestamp.
const ATTR_CMN_CRTIME=0x200;
const attr=Buffer.alloc(24),result=Buffer.alloc(40);
type GetAttr=(name:Buffer,request:Buffer,response:Buffer,length:number,options:number)=>number;
let getattrlist:GetAttr|undefined;

export function readCreatedMs(file:string):number {
  if(process.platform!=='darwin'||file.includes('\0'))return 0;
  if(!getattrlist){
    const {dlopen}=require('bun:ffi');
    getattrlist=dlopen('/usr/lib/libSystem.B.dylib',{getattrlist:{args:['cstring','ptr','ptr','u64','u64'],returns:'i32'}}).symbols.getattrlist;
    attr.writeUInt16LE(5,0);attr.writeUInt32LE(0x80000000+ATTR_CMN_CRTIME,4);
  }
  const name=Buffer.from((file.replace(/\/$/,'')||'/')+'\0');
  if(getattrlist(name,attr,result,result.length,1)!==0||result.readUInt32LE(0)<40||!(result.readUInt32LE(4)&ATTR_CMN_CRTIME))return 0;
  const millis=Number(result.readBigInt64LE(24))*1000+Number(result.readBigInt64LE(32))/1e6;
  return Number.isFinite(millis)&&Math.abs(millis)<=8.64e15?millis:0;
}
