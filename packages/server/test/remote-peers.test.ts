import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { db } from "../src/db.ts";
import { sealJson } from "../src/secrets.ts";
import { config } from "../src/config.ts";
import { approveDevice, claimPairCode, createPairCode, pairStatus, setOwner, _resetPairFailures } from "../src/auth.ts";
import { peerUrl, pairRemote, pollRemote, listPeers, getPeer, deletePeer } from "../src/remote-peers.ts";
import { proxyPeerHttp, proxyPeerUpgrade, closePeerProxyOn } from "../src/remote-peer-proxy.ts";

test("owner grant is explicit and desktop can revoke its last owner",()=>{
 _resetPairFailures();
 assert.equal(createPairCode({grantOwner:true}).grantOwner,false);
 const claim=claimPairCode(createPairCode({preApproved:true,grantOwner:true}).code,"desktop","test");
 assert.ok(claim.ok);
 assert.equal(pairStatus(claim.deviceId).owner,true);
 assert.equal(setOwner(claim.deviceId,false),true);
 const manual=claimPairCode(createPairCode().code,"manual","test");
 assert.ok(manual.ok);
 approveDevice(manual.deviceId,{owner:true});
 assert.equal(pairStatus(manual.deviceId).owner,true);
 const previous=config.trustLoopback;
 try {
  config.trustLoopback=false;
  assert.throws(()=>setOwner(manual.deviceId,false),/至少/);
 } finally {config.trustLoopback=previous;}
 setOwner(manual.deviceId,false);
});
test("URL safety",()=>{
 for(const url of ["http://example.com","https://user:pass@example.com","file:///tmp/x","http://172.32.1.2"]) assert.throws(()=>peerUrl(url));
 for(const url of ["https://example.com","http://127.0.0.1:1234","http://192.168.1.2","http://172.16.1.1","http://pi.local"]) assert.equal(peerUrl(url),new URL(url).origin);
});
test("native HTTP and websocket streams, auth and nested boundary",async()=>{
 const token="hh_test_remote_secret";
 let seenOrigin="", seenAuth="", seenPath="", ticketOrigin="", revoked=false;
 const remote=createServer((req,res)=>{
  seenPath=req.url||"";seenOrigin=String(req.headers.origin);seenAuth=String(req.headers.authorization||"");
  if(req.url==="/api/agents/fixture/browser/ticket"){ticketOrigin=seenOrigin;res.end("ticket");return;}
  if(revoked){res.writeHead(401);res.end();return;}
  if(req.url==="/api/stream"){res.writeHead(200,{"content-type":"application/octet-stream"});req.pipe(res);return;}
  if(req.headers.range){res.writeHead(206,{"content-range":"bytes 0-2/6"});res.end("abc");return;}
  res.end("ok");
 });
 const upstream=new WebSocketServer({noServer:true});
 remote.on("upgrade",(req,socket,head)=>upstream.handleUpgrade(req,socket,head,ws=>{
  if(req.url?.startsWith("/desktop/ws")||req.url?.startsWith("/browser/ws")) {
   assert.equal(req.headers.origin,remoteUrl);
   if(req.url.startsWith("/browser/ws"))assert.equal(req.headers.origin,ticketOrigin);
   if(req.url.startsWith("/desktop/ws"))assert.equal(ws.protocol,"binary");
   ws.on("message",(data,binary)=>ws.send(data,{binary}));return;
  }
  ws.on("message",data=>{assert.equal(JSON.parse(String(data)).token,token);ws.send(JSON.stringify({type:"hello",local:true}));});
 }));
 remote.listen(0,"127.0.0.1");await once(remote,"listening");
 const remoteUrl=`http://127.0.0.1:${(remote.address() as import("node:net").AddressInfo).port}`;
 db.prepare("INSERT INTO remote_peers(id,name,server_id,public_key,base_url,device_id,sealed_token,created_at) VALUES(?,?,?,?,?,?,?,?)").run("proxy-test","remote","remote-id","key",remoteUrl,"device",sealJson({token}),Date.now());
 const local=createServer((req,res)=>{if(!proxyPeerHttp(req,res)){res.writeHead(404);res.end();}});
 local.on("upgrade",(req,socket,head)=>{if(!proxyPeerUpgrade(req,socket,head))socket.destroy();});
 closePeerProxyOn(local);
 local.listen(0,"127.0.0.1");await once(local,"listening");
 const base=`http://127.0.0.1:${(local.address() as import("node:net").AddressInfo).port}/peer/proxy-test`;
 try {
  const payload=Buffer.alloc(5*1024*1024,123);
  const reply=await fetch(base+"/api/stream",{method:"POST",body:payload});
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()),payload);
  assert.equal(reply.headers.get("x-content-type-options"),"nosniff");
  assert.equal(reply.headers.get("referrer-policy"),"no-referrer");
  for (const path of ["/api/downloads/foo%2Fbar/start","/api/model/org%2Emodel"]) {
   assert.equal((await fetch(base+path)).status,200);assert.equal(seenPath,path);
  }
  assert.equal((await fetch(base+"/hooks/dl/signed",{headers:{origin:"null"}})).status,200);
  assert.equal(seenAuth,"");
  await fetch(base+"/api/system");
  assert.equal(seenOrigin,remoteUrl);assert.equal(seenAuth,`Bearer ${token}`);
  const range=await fetch(base+"/api/file",{headers:{range:"bytes=0-2"}});
  assert.equal(range.status,206);assert.equal(await range.text(),"abc");
  assert.equal((await fetch(base+"/api/remote-peers")).status,403);
  assert.equal((await fetch(base+"/peer/x/api/system")).status,403);
  assert.equal((await fetch(base+"/api/system",{headers:{origin:"null"}})).status,403);
  assert.equal((await fetch(base+"/api/system",{headers:{"x-forwarded-for":"8.8.8.8"}})).status,403);
  const ws=new WebSocket(base.replace("http:","ws:")+"/ws");
  const [data]=await once(ws,"message");
  assert.equal(JSON.parse(String(data)).type,"hello");
  assert.equal(getPeer("proxy-test")?.owner,1);
  db.prepare("UPDATE remote_peers SET sealed_token='broken' WHERE id='proxy-test'").run();
  assert.equal((await fetch(base+"/api/system")).status,500);
  db.prepare("UPDATE remote_peers SET sealed_token=? WHERE id='proxy-test'").run(sealJson({token}));
  await fetch(base+"/api/agents/fixture/browser/ticket",{method:"POST"});
  for(const path of ["/desktop/ws","/browser/ws"]) {
   const viewer=new WebSocket(base.replace("http:","ws:")+path,path==="/desktop/ws"?["binary"]:[]);
   await once(viewer,"open");
   if(path==="/desktop/ws")assert.equal(viewer.protocol,"binary");
   const echoed=once(viewer,"message");
   const frame=Buffer.alloc(path==="/desktop/ws"?5*1024*1024:1024,93);
   viewer.send(frame,{binary:true});
   const [data,binary]=await echoed;assert.equal(binary,true);assert.deepEqual(data,frame);
   const closed=once(viewer,"close");viewer.close();await closed;
  }
  revoked=true;
  const denied=await fetch(base+"/api/system");assert.equal(denied.status,401);assert.equal(denied.headers.get("x-pia-peer-auth-error"),"1");
  const closed=once(ws,"close");
  await deletePeer("proxy-test");await closed;
  assert.equal(getPeer("proxy-test"),undefined);
 } finally {
  for(const ws of upstream.clients)ws.terminate();
  upstream.close();local.closeAllConnections();remote.closeAllConnections();
  await Promise.all([new Promise<void>(r=>local.close(()=>r())),new Promise<void>(r=>remote.close(()=>r()))]);
 }
});
test("pairing immediate and manual approval stores only sealed credentials in database, views redact",async()=>{
 let approved=true;
 const remote=createServer((req,res)=>{
  res.setHeader("content-type","application/json");
  if(req.url==="/api/system/public")res.end(JSON.stringify({serverId:"pair-remote",publicKey:"pk",hostName:"远端 Mac"}));
  else if(req.url==="/api/pair/claim")res.end(JSON.stringify({serverId:"pair-remote",publicKey:"pk",deviceId:"dev",preApproved:approved}));
  else res.end(JSON.stringify(approved?{status:"active",token:"hh_pair_secret",owner:true}:{status:"pending"}));
 });
 remote.listen(0,"127.0.0.1");await once(remote,"listening");
 const url=`http://127.0.0.1:${(remote.address() as import("node:net").AddressInfo).port}`;
 try{
  const first=await pairRemote({url,code:"ABCDEFGH"});assert.equal(first.status,"active");
  approved=false;
  const second=await pairRemote({url,code:"ABCDEFGH"});assert.equal(second.status,"pending");
  assert.equal((await pollRemote(second.pendingId!)).status,"pending");
  approved=true;assert.equal((await pollRemote(second.pendingId!)).status,"active");
  assert.equal(listPeers().filter(p=>p.serverId==="pair-remote").length,1);
  assert.doesNotMatch(JSON.stringify(listPeers()),/hh_pair_secret|sealed_token/);
 } finally {remote.closeAllConnections();await new Promise<void>(r=>remote.close(()=>r()));}
});

test("direct connection failure is not reported as missing rendezvous",async()=>{
 await assert.rejects(pairRemote({url:"http://127.0.0.1:1",code:"ABCDEFGH"}),/连不上对方电脑/);
});

test("two real isolated Pi services: three pairing modes and revocation", {timeout:90000}, async()=>{
 const {startPeerProcess}=await import("./remote-peer-process.ts");
 const a=await startPeerProcess(false);
 let b:Awaited<ReturnType<typeof startPeerProcess>>|undefined;
 try {
  b=await startPeerProcess(true);
  const call=async(base:string,path:string,method="GET",body?:unknown,token?:string)=>{
   const res=await fetch(base+path,{method,headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:res.status,body:await res.json(),headers:res.headers};
  };
  for(const [preApproved,owner] of [[true,true],[false,true],[false,false]]) {
   const invitation=await call(b.base,"/api/pair/start","POST",{preApproved,owner},b.token);
   assert.equal(invitation.status,200);
   const pair=await call(a.base,"/api/remote-peers/pair","POST",{pairUrl:invitation.body.url});
   assert.equal(pair.status,200,JSON.stringify(pair.body));
   let peer=pair.body.peer;
   if(!preApproved){
    assert.equal(pair.body.status,"pending");
    const devices=await call(b.base,"/api/devices","GET",undefined,b.token);
    const pending=devices.body.find((d:{status:string})=>d.status==="pending");assert.ok(pending);
    assert.equal((await call(b.base,"/api/devices/"+pending.id+"/approve","POST",{owner},b.token)).status,200);
    const polled=await call(a.base,"/api/remote-peers/pair/"+pair.body.pendingId);
    assert.equal(polled.body.status,"active");peer=polled.body.peer;
   }
   assert.equal(peer.owner,owner);
   const prefix="/peer/"+peer.id;
   const settings=await call(a.base,prefix+"/api/settings","PUT",{onboarded:true});
   assert.equal(settings.status,owner?200:403,JSON.stringify(settings.body));
   if(!owner)assert.equal(settings.body.error,"local_only");
   const agy=await call(a.base,prefix+"/api/agy-rt-import");
   if(owner)assert.notEqual(agy.status,403);else assert.equal(agy.status,403);
   if(preApproved) {
    const created=await call(a.base,prefix+"/api/agents","POST",{name:"remote files",avatar:"R",color:"#123456"});
    assert.equal(created.status,200);
    const {uploadFile}=await import("./upload-helper.ts");
    const bytes=Buffer.alloc(5*1024*1024,87);
    const file=await uploadFile(a.base+prefix+"/api/agents/"+created.body.id+"/upload","sample.bin",bytes);
    const downloaded=await fetch(a.base+prefix+"/api/files/"+file.fileId);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
    const range=await fetch(a.base+prefix+"/api/files/"+file.fileId,{headers:{range:"bytes=2-100"}});
    assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),bytes.subarray(2,101));
    const play=await call(a.base,prefix+"/api/files/"+file.fileId+"/play-link");
    const signed=await fetch(a.base+prefix+play.body.url,{headers:{origin:"null"}});
    assert.equal(signed.status,200);assert.deepEqual(Buffer.from(await signed.arrayBuffer()),bytes);
    const html=await uploadFile(a.base+prefix+"/api/agents/"+created.body.id+"/upload","page.html","<h1>remote preview</h1>");
    const view=await call(a.base,prefix+"/api/files/"+html.fileId+"/view-link");
    const preview=await fetch(a.base+prefix+view.body.url,{headers:{origin:"null"}});
    assert.equal(preview.status,200);assert.match(await preview.text(),/remote preview/);
   }
   const ws=new WebSocket(a.base.replace("http:","ws:")+prefix+"/ws");
   const [hello]=await once(ws,"message");assert.equal(JSON.parse(String(hello)).local,owner);
   const event=once(ws,"message");
   await call(b.base,"/api/settings","PUT",{onboarded:false},b.token);
   const [updated]=await event;assert.equal(JSON.parse(String(updated)).type,"settings.changed");
   const devices=await call(b.base,"/api/devices","GET",undefined,b.token);
   const target=devices.body.find((d:{name:string;status:string})=>d.name!=="fixture admin"&&d.status==="active");assert.ok(target);
   const closed=once(ws,"close");
   if(owner)await call(b.base,"/api/devices/"+target.id,"DELETE",undefined,b.token);
   else await call(a.base,"/api/remote-peers/"+peer.id,"DELETE");
   const [code]=await closed;
   if(owner){
    assert.equal(code,4401);
    const denied=await call(a.base,prefix+"/api/settings");assert.equal(denied.status,401);assert.equal(denied.headers.get("x-pia-peer-auth-error"),"1");
   }
  }
  const ownInvite=await call(a.base,"/api/pair/start","POST",{preApproved:true,owner:true});
  const self=await call(a.base,"/api/remote-peers/pair","POST",{pairUrl:ownInvite.body.url});
  assert.equal(self.status,400);assert.match(self.body.error,/自己/);
 } finally {await b?.close();await a.close();}
});
