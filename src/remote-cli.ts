import {spawn} from 'node:child_process';
import {track} from './engine';

const remoteCommands=new Set(['space','search','explain','indexes','status','query-help','help']);
const searchValues=new Set(['--index','--scope','-s','--query','--limit','-n','--offset']);
const searchSwitches=new Set(['--snapshot','--json','--null','-0','--literal','--help','-h']);
const limit=16384;

export const REMOTE_HELP=`Usage: fe remote [user@]HOST -- COMMAND [arguments]

Use the system SSH client, normal host-key verification and an existing account.
Install a compatible fe on the remote PATH. Set a non-default port, key or
jump host in ~/.ssh/config and pass its Host alias. No listener is added by fe.

  fe remote fileserver -- space tree /srv/backups --depth 2 --json
  fe remote user@fileserver -- space top /var/log --min-size 100MiB
  fe remote fileserver -- search 'invoice ext:pdf' --index archive --json
  fe remote fileserver -- indexes --json
  fe remote fileserver -- help space

SSH allowlist: space, search, explain, indexes, status, query-help, help.
Search/explain require an existing index; rebuilds, profile changes and
destructive actions are not accepted. Remote paths are evaluated on the server.
`;

function assertArgs(input:unknown):asserts input is string[]{
  if(!Array.isArray(input)||input.length<1||input.length>64||
    input.some(x=>typeof x!=='string'||x.includes('\0')||x.length>4096)||
    Buffer.byteLength(JSON.stringify(input))>limit)throw Error('Invalid remote request');
  const [cmd,...args]=input as string[];
  if(!remoteCommands.has(cmd))throw Error('Command not allowed over fe remote');
  if(cmd==='space'||cmd==='help')return;
  if(cmd==='indexes'||cmd==='status'||cmd==='query-help'){
    if(args.some(x=>!['--json','--names','--help','-h'].includes(x)))throw Error('Use the read-only list/status form');
    return;
  }
  for(let i=0;i<args.length;i++){
    const a=args[i];if(a==='--')break;
    if(!a.startsWith('-')||searchSwitches.has(a))continue;
    if(!searchValues.has(a))throw Error('Option not allowed for a remote indexed search: '+a);
    if(args[++i]===undefined||args[i].startsWith('--')&&a!=='--query')throw Error('Missing value for '+a);
  }
}
export async function readRemote():Promise<string[]>{
  let size=0;const chunks:Buffer[]=[];
  for await(const chunk of process.stdin){
    const b=Buffer.from(chunk);size+=b.length;if(size>limit)throw Error('Remote request exceeds 16 KiB');chunks.push(b);
  }
  let args:unknown;
  try{args=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Error('Invalid remote request JSON');}
  assertArgs(args);return args;
}
export async function runRemote(argv:string[]){
  const [host,sep,...args]=argv;
  if(!host||host==='--help'||host==='-h'||host==='help'){console.log(REMOTE_HELP);return;}
  // Host aliases, DNS, IPv4 and bracketed IPv6. Never allow SSH option injection.
  if(!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\[[a-fA-F0-9:.]+\])$/.test(host)||host.length>255||sep!=='--')
    throw Error('Use fe remote [user@]HOST -- COMMAND [arguments]');
  assertArgs(args);
  // The SSH command is constant. Paths/terms are JSON data on stdin, not
  // shell fragments, and the receiving CLI checks the same allowlist.
  const child=track(spawn('ssh',['-T','--',host,'fe _remote-read'],{stdio:['pipe','inherit','inherit']}));
  const status=new Promise<number>((resolve,reject)=>{
    child.once('error',reject);child.once('close',code=>resolve(code??1));
  });
  child.stdin?.on('error',()=>{});
  child.stdin?.end(JSON.stringify(args));
  const code=await status;
  if(code!==0)process.exitCode=code;
}
