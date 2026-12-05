import { fork } from "node:child_process";
import { once } from "node:events";
export async function startPeerProcess(remote:boolean) {
 const child=fork(new URL("./remote-peer-server.ts",import.meta.url),[],{execArgv:["--import","tsx"],env:{...process.env,PIA_TEST_REMOTE:remote?"1":"0"},stdio:["ignore","pipe","pipe","ipc"]});
 let logs="";
 child.stdout?.on("data",b=>{logs=(logs+String(b)).slice(-10000);});
 child.stderr?.on("data",b=>{logs=(logs+String(b)).slice(-10000);});
 const timer=setTimeout(()=>child.kill("SIGKILL"),60000);
 try {
  const info=await new Promise<{port:number;token:string}>((resolve,reject)=>{
   child.once("message",m=>resolve(m as {port:number;token:string}));
   child.once("exit",code=>reject(new Error("fixture exited "+code+" "+logs)));
  });
  clearTimeout(timer);
  return {base:"http://127.0.0.1:"+info.port,token:info.token,async close(){
   if(child.exitCode!==null)return;
   const end=once(child,"exit");child.kill("SIGTERM");
   const kill=setTimeout(()=>child.kill("SIGKILL"),5000);await end;clearTimeout(kill);
  }};
 } catch(e){clearTimeout(timer);child.kill("SIGKILL");throw e;}
}
