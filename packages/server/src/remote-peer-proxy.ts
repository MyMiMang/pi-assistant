/** Native streaming transport: never buffer HTTP payloads or pass through Hono compression. */
import { request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { isLocalRequest } from "./auth.ts";
import { getPeer, peerToken, refreshPeerUrl, setPeerCloser, touchPeer } from "./remote-peers.ts";
const connections=new Map<string,Set<WebSocket>>();
const hop=new Set(["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade"]);
function headersOf(req:IncomingMessage) {
	return new Headers(Object.entries(req.headers).flatMap(([k,v])=>v===undefined?[]:[[k,Array.isArray(v)?v.join(","):v]]));
}
function local(req:IncomingMessage) {
	const h=headersOf(req);
	return isLocalRequest(req.socket.remoteAddress,h);
}
function parse(req:IncomingMessage) {
 const raw=req.url||"/";
 const m=/^\/peer\/([^/?]+)(\/[^?]*)(\?.*)?$/.exec(raw);
 if (!m) return null;
 try {
  const id=decodeURIComponent(m[1]);
  if (!id || /[\\/]/.test(id) || id.includes("..")) return null;
  for (const segment of m[2].split("/")) {
   const decoded=decodeURIComponent(segment).trim();
   if (decoded===".." || decoded==="." || decoded.includes("\\")) return null;
  }
  const normalized=new URL(m[2],"http://localhost");
  if (normalized.origin!=="http://localhost") return null;
  return {id,path:normalized.pathname,search:m[3]||""};
 } catch { return null; }
}
function clean(headers:IncomingMessage["headers"],response=false) {
	const excluded=new Set([...hop,...String(headers.connection||"").toLowerCase().split(",").map(v=>v.trim())]);
	if (!response) for(const k of ["cookie","referer","authorization","host","origin"]) excluded.add(k);
	else excluded.add("set-cookie");
	return Object.fromEntries(Object.entries(headers).filter(([k])=>!excluded.has(k)&&!(response&&k.startsWith("access-control-"))));
}
export function proxyPeerHttp(req:IncomingMessage,res:ServerResponse):boolean {
	if (!req.url?.startsWith("/peer/")) return false;
	const fail=(status:number,error:string)=>{res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify({error}));};
	if (!local(req)) {fail(403,"local_only");return true;}
	const route=parse(req);
	if (!route) {fail(404,"not_found");return true;}
	if (route.path.startsWith("/peer/")||route.path.startsWith("/api/remote-peers")) {fail(403,"nested_peer_forbidden");return true;}
	if (!route.path.startsWith("/api/")&&!route.path.startsWith("/hooks/dl/")) {fail(404,"not_found");return true;}
	if (req.headers.origin==="null" && !(route.path.startsWith("/hooks/dl/") && ["GET","HEAD"].includes(req.method||"GET"))) {fail(403,"forbidden_origin");return true;}
	const p=getPeer(route.id);
	if (!p) {fail(404,"not_found");return true;}
	const retryable=["GET","HEAD","OPTIONS"].includes(req.method||"GET");
	let active:ReturnType<typeof httpRequest>|undefined, stopped=false;
	res.on("close",()=>{stopped=true;if(!res.writableEnded) active?.destroy();});
	const run=(base:string,retried=false)=>{
		if(stopped) return;
		const url=new URL(route.path+route.search,base);
		if (url.origin!==new URL(base).origin) {fail(403,"invalid_path");return;}
		const headers=clean(req.headers);
		headers.origin=url.origin;
		try { if(route.path.startsWith("/api/")) headers.authorization=`Bearer ${peerToken(p)}`; }
		catch {fail(500,"peer_credentials_unavailable");return;}
		const retry=async()=>{
			try {run(await refreshPeerUrl(p.id),true);} catch {if(!stopped&&!res.headersSent) fail(502,"peer_offline");}
		};
		active=(url.protocol==="https:"?httpsRequest:httpRequest)(url,{method:req.method,headers},up=>{
			if(retryable&&!retried&&p.entry_origin&&[502,503,530].includes(up.statusCode||0)){up.resume();void retry();return;}
			const output=clean(up.headers,true);
			output["x-content-type-options"]="nosniff";
			output["referrer-policy"]="no-referrer";
			if(up.statusCode===401) output["x-pia-peer-auth-error"]="1";
			res.writeHead(up.statusCode||502,output);
			if((up.statusCode||500)<400) touchPeer(p.id);
			up.on("error",()=>res.destroy());
			up.pipe(res);
		});
		active.on("error",()=>{
			if(stopped) return;
			if(retryable&&!retried&&p.entry_origin) void retry();
			else if(!res.headersSent) fail(502,"peer_offline"); else res.destroy();
		});
		req.on("aborted",()=>active?.destroy());
		if(retryable) active.end(); else req.pipe(active);
	};
	run(p.base_url);
	return true;
}
function closePeer(id:string) {
	for(const ws of connections.get(id)||[]) ws.terminate();
	connections.delete(id);
}
setPeerCloser(closePeer);
const wss=new WebSocketServer({noServer:true,maxPayload:4*1024*1024});
const desktopWss=new WebSocketServer({noServer:true,maxPayload:8*1024*1024,handleProtocols:p=>p.has("binary")?"binary":false});
export function proxyPeerUpgrade(req:IncomingMessage,socket:Duplex,head:Buffer):boolean {
	if(!req.url?.startsWith("/peer/")) return false;
	const route=parse(req), p=route&&getPeer(route.id);
	if(!local(req)||req.headers.origin==="null"||!route||!p||!["/ws","/desktop/ws","/browser/ws"].includes(route.path)){socket.destroy();return true;}
	(route.path==="/desktop/ws"?desktopWss:wss).handleUpgrade(req,socket,head,client=>{
		const set=connections.get(p.id)||new Set<WebSocket>();connections.set(p.id,set);set.add(client);
		let upstream:WebSocket|undefined,closed=false,bytes=0;
		const queue:{data:RawData;binary:boolean}[]=[];
		const finish=(code=1000)=>{
			if(closed) return;closed=true;queue.length=0;
			for(const ws of [client,upstream]) if(ws) {set.delete(ws);if(ws.readyState===WebSocket.OPEN) ws.close(code);else ws.terminate();}
			if(!set.size) connections.delete(p.id);
		};
		const connect=(base:string,retried=false)=>{
			const u=new URL(route.path+route.search,base);u.protocol=u.protocol==="https:"?"wss:":"ws:";
			const ws=new WebSocket(u,route.path==="/desktop/ws"?["binary"]:[],{headers:{origin:new URL(base).origin},handshakeTimeout:10_000,maxPayload:(route.path==="/desktop/ws"?8:4)*1024*1024});
			upstream=ws;set.add(ws);let opened=false,retrying=false,seenHello=false;
			ws.on("open",()=>{
				opened=true;
				try {if(route.path==="/ws") ws.send(JSON.stringify({type:"auth",token:peerToken(p)}));}
				catch {finish(1011);return;}
				for(const item of queue.splice(0)) ws.send(item.data,{binary:item.binary});bytes=0;
			});
			ws.on("message",(data,binary)=>{
				if(route.path==="/ws"&&!binary&&!seenHello) try {const m=JSON.parse(String(data));if(m.type==="hello") {seenHello=true;touchPeer(p.id,m.local===true);}}catch{}
				if(client.readyState===WebSocket.OPEN) {if(client.bufferedAmount>4*1024*1024) finish(1009);else client.send(data,{binary});}
			});
			ws.on("error",()=>{
				if(!opened&&!retried&&p.entry_origin&&!closed){retrying=true;set.delete(ws);void refreshPeerUrl(p.id).then(base=>{if(!closed)connect(base,true);},()=>finish(1011));}
				else finish(1011);
			});
			ws.on("close",code=>{set.delete(ws);if(!retrying)finish(code===4401?4401:1000);});
		};
		client.on("message",(data,binary)=>{
			if(upstream?.readyState===WebSocket.OPEN){if(upstream.bufferedAmount>4*1024*1024)finish(1009);else upstream.send(data,{binary});}
			else {bytes+=Array.isArray(data)?data.reduce((n,b)=>n+b.length,0):data.byteLength;if(queue.length>=64||bytes>4*1024*1024)finish(1009);else queue.push({data,binary});}
		});
		client.on("close",()=>finish());client.on("error",()=>finish());connect(p.base_url);
	});
	return true;
}
export function closePeerProxyOn(server:Server) {
	server.once("close",()=>{for(const id of connections.keys())closePeer(id);wss.close();desktopWss.close();});
}
