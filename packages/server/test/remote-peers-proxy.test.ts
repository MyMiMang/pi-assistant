import "./setup.ts";
import assert from "node:assert/strict";
import {test} from "node:test";
import {createServer} from "node:http";
import {createServer as httpsServer} from "node:https";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {getCACertificates,setDefaultCACertificates} from "node:tls";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {generateKeyPairSync,sign} from "node:crypto";
import {once} from "node:events";
import {db} from "../src/db.ts";
import {sealJson} from "../src/secrets.ts";
import {registrationMessage} from "../src/identity.ts";
import {proxyPeerHttp} from "../src/remote-peer-proxy.ts";
import {getPeer} from "../src/remote-peers.ts";
test("signed rendezvous refresh retries 502 and rejects tampering",async()=>{
 const tls=mkdtempSync(join(tmpdir(),"peer-ca-"));
 execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",tls+"/key.pem","-out",tls+"/cert.pem","-days","2","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost,IP:127.0.0.1"],{stdio:"ignore"});
 const previous=getCACertificates();setDefaultCACertificates([...previous,readFileSync(tls+"/cert.pem","utf8")]);
 const destination=httpsServer({key:readFileSync(tls+"/key.pem"),cert:readFileSync(tls+"/cert.pem")},(_req,res)=>res.end("fresh"));
 const old=createServer((_req,res)=>{res.writeHead(502);res.end();});
 const keys=generateKeyPairSync("ed25519");let corrupt=false;
 const urlOf=(s:ReturnType<typeof createServer>,scheme="http")=>scheme+"://127.0.0.1:"+(s.address() as import("node:net").AddressInfo).port;
 const entry=createServer((_req,res)=>{
  const url=urlOf(destination,"https"),ts=Date.now();
  const sig=sign(null,Buffer.from(registrationMessage("refresh-target",url,ts)),keys.privateKey).toString("base64url");
  res.setHeader("content-type","application/json");res.end(JSON.stringify({url,ts,sig:corrupt?"invalid":sig}));
 });
 const local=createServer((req,res)=>{if(!proxyPeerHttp(req,res))res.end();});
 const servers=[destination,old,entry,local];
 try {
  for(const s of servers){s.listen(0,"127.0.0.1");await once(s,"listening");}
  db.prepare("INSERT INTO remote_peers(id,name,server_id,public_key,base_url,entry_origin,device_id,sealed_token,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run("refresh","fixture","refresh-target",keys.publicKey.export({format:"jwk"}).x!,urlOf(old),urlOf(entry),"dev",sealJson({token:"hh_fixture"}),Date.now());
  const oldUrl=urlOf(old);
  const path=urlOf(local)+"/peer/refresh/api/system";
  const result=await fetch(path);assert.equal(result.status,200);assert.equal(await result.text(),"fresh");
  assert.equal(getPeer("refresh")?.base_url,urlOf(destination,"https"));
  old.closeAllConnections();await new Promise<void>(r=>old.close(()=>r()));
  db.prepare("UPDATE remote_peers SET base_url=? WHERE id='refresh'").run(oldUrl);
  assert.equal((await fetch(path)).status,200);
  db.prepare("UPDATE remote_peers SET base_url=? WHERE id='refresh'").run(oldUrl);corrupt=true;
  assert.equal((await fetch(path)).status,502);assert.equal(getPeer("refresh")?.base_url,oldUrl);
 } finally {setDefaultCACertificates(previous);rmSync(tls,{recursive:true,force:true});for(const s of servers){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}}
});
