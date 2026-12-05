/** Saved remote computers. Credentials never cross the view boundary. */
import { createPublicKey, verify } from "node:crypto";
import { hostname } from "node:os";
import { db, now, uid } from "./db.ts";
import { identity, registrationMessage } from "./identity.ts";
import { sealJson, openJson } from "./secrets.ts";
interface Peer {
	id: string; name: string; server_id: string; public_key: string; base_url: string;
	entry_origin: string | null; device_id: string; sealed_token: string; owner: number;
	created_at: number; last_used_at: number | null;
}
export function peerUrl(value: string, httpsOnly = false) {
	const u = new URL(value);
	const privateHost = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9.-]+\.local)$/i.test(u.hostname);
	if (u.username || u.password || (u.protocol !== "https:" && (httpsOnly || u.protocol !== "http:" || !privateHost))) throw new Error("不支持的远端地址");
	return u.origin;
}
export const getPeer = (id: string) => db.prepare("SELECT * FROM remote_peers WHERE id=?").get(id) as Peer | undefined;
export const peerView = (p: Peer) => ({ id:p.id, name:p.name, serverId:p.server_id, baseUrl:p.base_url, hasEntry:!!p.entry_origin, owner:!!p.owner, createdAt:p.created_at, lastUsedAt:p.last_used_at });
export const listPeers = () => (db.prepare("SELECT * FROM remote_peers ORDER BY created_at DESC").all() as unknown as Peer[]).map(peerView);
export function peerToken(p: Peer) { return openJson<{token:string}>(p.sealed_token)!.token; }
export function touchPeer(id: string, owner?: boolean) {
	if (owner !== undefined) db.prepare("UPDATE remote_peers SET owner=? WHERE id=?").run(owner ? 1 : 0,id);
	db.prepare("UPDATE remote_peers SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<?)").run(now(),id,now()-60_000);
}
export class RemotePeerError extends Error {}
async function jsonRequest(base: string, path: string, init: RequestInit = {}) {
	const response = await fetch(new URL(path,base), { ...init, redirect:"error", signal:AbortSignal.timeout(10_000) }).catch(()=>{throw new RemotePeerError("连不上对方电脑，请检查地址与远程访问状态");});
	if (!response.ok) {
  const body=await response.json().catch(()=>({}));
  const messages:Record<string,string>={invalid_or_expired:"配对码无效或已过期，请在对方电脑重新生成",too_many_attempts:"尝试次数过多，请稍后再试",rate_limited:"请求过于频繁，请稍后再试"};
  throw new RemotePeerError(response.status===401?"unauthorized":messages[body.error]||"远端请求失败");
 }
	return response.json();
}
type Destination = { baseUrl:string; entryOrigin:string|null; serverId:string; publicKey:string };
async function refresh(d: Destination) {
	if (!d.entryOrigin) throw new Error("没有固定入口");
	const rec = await jsonRequest(d.entryOrigin,`/api/servers/${encodeURIComponent(d.serverId)}`);
	const base = peerUrl(rec.url,true);
	const key = createPublicKey({ key:{ kty:"OKP", crv:"Ed25519", x:d.publicKey }, format:"jwk" });
	if (typeof rec.ts!=="number" || !Number.isFinite(rec.ts) || rec.ts<=0 || typeof rec.sig!=="string" || !verify(null,Buffer.from(registrationMessage(d.serverId,rec.url,rec.ts)),key,Buffer.from(rec.sig,"base64url"))) throw new Error("远端地址签名无效");
	return base;
}
const refreshing = new Map<string,Promise<string>>();
export function refreshPeerUrl(id: string): Promise<string> {
	const existing = refreshing.get(id);
	if (existing) return existing;
	const promise = (async () => {
		const p=getPeer(id);
		if (!p) throw new Error("远端电脑不存在");
		const url=await refresh({baseUrl:p.base_url,entryOrigin:p.entry_origin,serverId:p.server_id,publicKey:p.public_key});
		db.prepare("UPDATE remote_peers SET base_url=? WHERE id=?").run(url,id);
		return url;
	})().finally(()=>refreshing.delete(id));
	refreshing.set(id,promise);
	return promise;
}
interface Pending extends Destination { deviceId:string; name:string; expires:number }
const pending = new Map<string,Pending>();
function sweep() {
	for (const [id,p] of pending) if (p.expires<=now()) pending.delete(id);
}
function save(p: Pending, token:string, owner:boolean) {
	db.prepare(`INSERT INTO remote_peers(id,name,server_id,public_key,base_url,entry_origin,device_id,sealed_token,owner,created_at)
	VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(server_id) DO UPDATE SET name=excluded.name,public_key=excluded.public_key,base_url=excluded.base_url,
	entry_origin=excluded.entry_origin,device_id=excluded.device_id,sealed_token=excluded.sealed_token,owner=excluded.owner`)
	.run(uid("peer"),p.name,p.serverId,p.publicKey,p.baseUrl,p.entryOrigin,p.deviceId,sealJson({token}),owner?1:0,now());
	return peerView(db.prepare("SELECT * FROM remote_peers WHERE server_id=?").get(p.serverId) as unknown as Peer);
}
export async function pairRemote(b: {pairUrl?:string;url?:string;code?:string;name?:string;clientName?:string}) {
	let baseUrl= b.url ?? "", code=b.code ?? "", serverId="", publicKey="", entryOrigin:string|null=null;
	if (b.pairUrl) {
		const link=new URL(b.pairUrl), params=new URLSearchParams(link.hash.slice(1)||link.search.slice(1));
		baseUrl=params.get("u")||link.origin;
		code=params.get("c")||code;
		serverId=params.get("sid")||"";
		publicKey=params.get("pk")||"";
		if (link.origin!==new URL(baseUrl).origin) entryOrigin=peerUrl(link.origin,true);
	}
	baseUrl=peerUrl(baseUrl);
	if (!code.trim()) throw new Error("请输入配对码");
	if (serverId===identity().serverId) throw new Error("不能连接这台电脑自己");
	const d={baseUrl,entryOrigin,serverId,publicKey};
	let info;
	try { info=await jsonRequest(baseUrl,"/api/system/public"); }
	catch (e) { if (!d.entryOrigin) throw e; d.baseUrl=await refresh(d); info=await jsonRequest(d.baseUrl,"/api/system/public"); }
	if ((serverId && serverId!==info.serverId)||(publicKey && publicKey!==info.publicKey)) throw new Error("远端身份不匹配");
	if (info.serverId===identity().serverId) throw new Error("不能连接这台电脑自己");
	const claimed=await jsonRequest(d.baseUrl,"/api/pair/claim",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code,name:b.clientName||`${hostname()}（桌面 Pi）`,platform:`desktop-${process.platform}`})});
	if (claimed.serverId!==info.serverId || claimed.publicKey!==info.publicKey) throw new Error("远端身份不匹配");
	const p:Pending={...d,serverId:info.serverId,publicKey:info.publicKey,deviceId:claimed.deviceId,name:b.name?.trim()||info.hostName||"远端电脑",expires:now()+600_000};
	if (claimed.preApproved) {
		const status=await jsonRequest(p.baseUrl,`/api/pair/status/${encodeURIComponent(p.deviceId)}`);
		if (status.status!=="active"||!status.token) throw new Error("配对凭据不可用");
		return {status:"active",peer:save(p,status.token,status.owner===true)};
	}
	sweep();
	while (pending.size>=32) pending.delete(pending.keys().next().value!);
	const id=uid("pair"); pending.set(id,p);
	return {status:"pending",pendingId:id,peerName:p.name,baseUrl:p.baseUrl};
}
export async function pollRemote(id:string) {
	sweep(); const p=pending.get(id);
	if (!p) return {status:"expired"};
	const status=await jsonRequest(p.baseUrl,`/api/pair/status/${encodeURIComponent(p.deviceId)}`);
	if (status.status==="active" && status.token) {
		const peer=save(p,status.token,status.owner===true); pending.delete(id);
		return {status:"active",peer};
	}
	if (status.status!=="pending") pending.delete(id);
	return {status:status.status==="pending"?"pending":status.status==="rejected"?"rejected":"expired"};
}
export const cancelRemotePair = (id:string) => { pending.delete(id); };
export function patchPeer(id:string,b:{name?:string;baseUrl?:string}) {
	if (!getPeer(id)) throw new Error("远端电脑不存在");
	if (b.name!==undefined) {
		if (typeof b.name!=="string"||!b.name.trim()) throw new Error("名称不能为空");
		db.prepare("UPDATE remote_peers SET name=? WHERE id=?").run(b.name.trim().slice(0,120),id);
	}
	if (b.baseUrl!==undefined) db.prepare("UPDATE remote_peers SET base_url=? WHERE id=?").run(peerUrl(b.baseUrl),id);
	return peerView(getPeer(id)!);
}
let closePeer = (_id:string) => {};
export const setPeerCloser = (fn:(id:string)=>void) => {closePeer=fn;};
export async function deletePeer(id:string) {
	const p=getPeer(id);
	if (!p) return;
	try { await fetch(new URL(`/api/devices/${encodeURIComponent(p.device_id)}`,p.base_url),{method:"DELETE",headers:{authorization:`Bearer ${peerToken(p)}`},redirect:"error",signal:AbortSignal.timeout(2000)}); } catch {}
	closePeer(id);
	db.prepare("DELETE FROM remote_peers WHERE id=?").run(id);
}
export async function probePeer(id:string) {
	const p=getPeer(id);
	if (!p) throw new Error("远端电脑不存在");
	try {
		let result;
		const request=()=>jsonRequest(getPeer(id)!.base_url,"/api/system",{headers:{authorization:`Bearer ${peerToken(p)}`}});
		try { result=await request(); } catch(e) { if (!p.entry_origin || (e as Error).message==="unauthorized") throw e; await refreshPeerUrl(id); result=await request(); }
		const owner=result.local===true||result.owner===true;
		touchPeer(id,owner);
		return {ok:true,online:true,owner,serverId:p.server_id,appVersion:result.appVersion};
	} catch(e) { return {ok:false,reason:(e as Error).message==="unauthorized"?"unauthorized":"offline",message:"远端连接不可用，请检查配对与网络"}; }
}
