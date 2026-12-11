#!/usr/bin/env bash
# Independent acceptance probe for the actual packaged inotify helper; no source changes or package installs.
set -euo pipefail
helper="${1:?pass the path to the freshly built fe-events binary}"
arch="${2:-arm64}"
[[ "$arch" == arm64 || "$arch" == amd64 ]]
[[ -x "$helper" ]]
printf 'Helper SHA-256: '; shasum -a 256 "$helper"
helper="$(cd "$(dirname "$helper")" && pwd)/$(basename "$helper")"
context="${FE_DOCKER_CONTEXT:-$(docker context show)}"
docker --context "$context" run -i --rm --init --platform "linux/$arch" --network=none --mount "type=bind,source=$helper,target=/probe/fe-events,readonly" oven/bun:1.4.5 bun run - <<'JS'
import {mkdirSync, writeFileSync, unlinkSync} from 'node:fs';
const setup = '/tmp/fe-probe', parent = setup+'/root', nested=parent+'/docs';
mkdirSync(nested, {recursive:true});
async function probe(roots){
  const proc = Bun.spawn(['/probe/fe-events'], {stdin:'pipe',stdout:'pipe',stderr:'inherit'});
  proc.stdin.write(JSON.stringify({roots: roots.map(path=>({path,since:Date.now()/1000}))}));
  await proc.stdin.flush();
  proc.stdin.end();
  const packets=[];
  const receive=(async()=>{ for await(const line of proc.stdout.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({start(){this.tail=''},transform(chunk,ctl){const lines=(this.tail+chunk).split('\n');this.tail=lines.pop();for(const line of lines)if(line)ctl.enqueue(line)}}))) packets.push(JSON.parse(line)); })();
  const until=async(predicate)=>{for(let i=0;i<60;i++){if(predicate())return true;await Bun.sleep(25)}return false};
  try {
    if(!await until(()=>roots.every(root=>packets.some(p=>p.root===root&&p.ready))))throw Error('helper never announced ready');
    const path=nested+'/probe.txt';
    const seen=(root,flag)=>packets.some(p=>p.root===root&&p.events?.some(e=>e.path===path&&(e.flags&flag)));
    writeFileSync(path,'test');
    await until(()=>roots.every(root=>seen(root,0x100)));
    unlinkSync(path);
    await until(()=>roots.every(root=>seen(root,0x200)));
    return roots.map(root=>({root,created:seen(root,0x100),deleted:seen(root,0x200)}));
  } finally {proc.kill();await proc.exited;await receive;}
}
const one=await probe([nested]);
const many=await probe([parent,nested]);
const reverse=await probe([nested,parent]);
console.log(JSON.stringify({singleRoot:one,overlappingRoots:many,reversedRoots:reverse},null,2));
if([...one,...many,...reverse].some(x=>!x.created||!x.deleted))process.exitCode=1;
JS
