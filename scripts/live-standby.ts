import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

// launchd owns the interval. Start the journal directly, without a search
// server/search reader or a second Bun intermediary. Nothing stays resident.
async function runWindow(cli: string, seconds: number): Promise<void> {
  const started=performance.now();
  const child=spawn(cli,["_standby-window"],{
    detached:true,stdio:["ignore","pipe","pipe"],
    env:{...process.env,FE_LIVE_STANDBY:"1",FE_LIVE_OWNER_PID:String(process.pid)},
  });
  let log="",buffer="",stopping=false,cancelled=false,ready=false,forced=false;
  let escalation:ReturnType<typeof setTimeout>|undefined;
  const report=process.env.FE_STANDBY_REPORT==='1';
  child.stderr.setEncoding("utf8").on("data",s=>{log=(log+s).slice(-2048);});
  child.stdout.setEncoding("utf8").on("data",s=>{
    if(ready)return;
    buffer+=s;
    if(buffer.length>2048)return;
    if(!buffer.includes("\n"))return;
    try{
      const event=JSON.parse(buffer.slice(0,buffer.indexOf("\n")));
      if(event.ready===true&&event.pid===child.pid){
        ready=true;
        if(report)console.log(JSON.stringify({ready:true,workerPid:child.pid,startupMs:Math.round(performance.now()-started)}));
      }
    }catch{/* Missing readiness is failure, not a successful empty run. */}
  });
  const exited=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{
    child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));
  });
  const shutdownLead=seconds>=20?5000:0;
  const stop=(graceMs:number)=>{
    if(stopping||child.exitCode!==null||child.signalCode!==null)return;
    stopping=true;child.kill('SIGTERM');
    escalation=setTimeout(()=>{
      if(child.exitCode!==null||child.signalCode!==null)return;
      forced=true;
      try{if(child.pid)process.kill(-child.pid,'SIGKILL');}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')child.kill('SIGKILL');}
    },graceMs);
  };
  const cancel=()=>{cancelled=true;stop(3000);};
  process.on('SIGTERM',cancel);process.on('SIGINT',cancel);
  const deadline=setTimeout(()=>stop(3000+shutdownLead),seconds*1000-shutdownLead);
  try{
    const {code,signal}=await exited;
    if(forced||!stopping||(!ready&&!cancelled)||(code!==143&&signal!=='SIGTERM'))
      throw Error(`fe journal window failed (exit ${code??signal}, ready=${ready}): ${log.trim()}`);
  }finally{
    process.off('SIGTERM',cancel);process.off('SIGINT',cancel);clearTimeout(deadline);clearTimeout(escalation);
  }
}

const [cli="",duration=""]=process.argv.slice(2),seconds=Number(duration);
if(!isAbsolute(cli)||!Number.isInteger(seconds)||seconds<1||seconds>120)
  throw Error("Usage: bun live-standby.ts /absolute/path/to/fe <1–120 seconds>");
await runWindow(cli,seconds);
