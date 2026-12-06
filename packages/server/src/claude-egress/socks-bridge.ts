import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { connect as secureConnect } from "node:tls";
import { once } from "node:events";
import type { ProxySettings } from "./config.ts";

export interface Bridge { url: string; close(): void }
const failure = () => new Error("无法通过 Claude 专属代理连接");

async function read(socket: Socket, size: number): Promise<Buffer> {
 while (true) {
  if (socket.destroyed || socket.readableEnded) throw failure();
  const bytes = socket.read(size) as Buffer | null;
  if (bytes) return bytes;
  await new Promise<void>((resolve, reject) => {
   const cleanup = () => { socket.off("readable", ready); socket.off("close", closed); socket.off("end", closed); };
   const ready = () => { cleanup(); resolve(); };
   const closed = () => { cleanup(); reject(failure()); };
   socket.once("readable", ready).once("end", closed).once("close", closed);
  });
 }
}

async function socks(socket: Socket, proxy: ProxySettings, host: string, port: number) {
 const credentials = !!proxy.username || !!proxy.password;
 socket.write(Buffer.from([5, 1, credentials ? 2 : 0]));
 const method = await read(socket, 2);
 if (method[0] !== 5 || method[1] !== (credentials ? 2 : 0)) throw failure();
 if (credentials) {
  const user = Buffer.from(proxy.username ?? "");
  const pass = Buffer.from(proxy.password ?? "");
  if (!user.length || !pass.length || user.length > 255 || pass.length > 255) throw failure();
  socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
  const response = await read(socket, 2);
  if (response[0] !== 1 || response[1] !== 0) throw failure();
 }
 const domain = Buffer.from(host);
 if (domain.length > 255) throw failure();
 socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, domain.length]), domain, Buffer.from([port >> 8, port & 255])]));
 const reply = await read(socket, 4);
 if (reply[0] !== 5 || reply[1] !== 0 || reply[2] !== 0) throw failure();
 const length = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await read(socket, 1))[0] : 0;
 if (!length) throw failure();
 await read(socket, length + 2);
}

async function httpTunnel(socket: Socket, proxy: ProxySettings, host: string, port: number) {
 const address = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
 const auth = proxy.username || proxy.password ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}\r\n` : "";
 socket.write(`CONNECT ${address} HTTP/1.1\r\nHost: ${address}\r\n${auth}\r\n`);
 const bytes: number[] = [];
 while (bytes.length < 16384) {
  bytes.push((await read(socket, 1))[0]);
  if (bytes.slice(-4).join(",") !== "13,10,13,10") continue;
  if (!/^HTTP\/1\.[01] 200(?: |\r)/.test(Buffer.from(bytes).toString("ascii"))) throw failure();
  return;
 }
 throw failure();
}

export function startLoginProxy(proxy: ProxySettings) { return startBridge(proxy, true); }

export async function startBridge(proxy: ProxySettings, loginOnly = false): Promise<Bridge> {
 const token = randomBytes(32).toString("hex");
 const expected = Buffer.from(`Basic ${Buffer.from(`pia:${token}`).toString("base64")}`);
 const sockets = new Set<Socket>();
 let closed = false;
 const track = (socket: Socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => socket.destroy());
  if (closed) socket.destroy();
 };
 const authorized = (socket: Socket, value?: string) => {
  const actual = Buffer.from(value ?? "");
  return socket.remoteAddress === "127.0.0.1" && (loginOnly || (expected.length === actual.length && timingSafeEqual(expected, actual)));
 };
 async function tunnel(host: string, port: number, client: Socket) {
  if (closed || client.destroyed) throw failure();
  const options = { host: proxy.host, port: proxy.port, family: proxy.forceIpv4 ? 4 : undefined };
  const socket = proxy.protocol === "https" ? secureConnect({ ...options, servername: isIP(proxy.host) ? undefined : proxy.host }) : connect(options);
  track(socket);
  const cancel = () => socket.destroy();
  client.once("close", cancel);
  socket.once("close", () => client.off("close", cancel));
  const timer = setTimeout(cancel, 10_000);
  timer.unref();
  try {
   await Promise.race([once(socket, proxy.protocol === "https" ? "secureConnect" : "connect"), once(socket, "close").then(() => { throw failure(); })]);
   if (proxy.protocol === "socks5") await socks(socket, proxy, host, port);
   else await httpTunnel(socket, proxy, host, port);
   return socket;
  } catch { socket.destroy(); throw failure(); }
  finally { clearTimeout(timer); }
 }
 function destination(raw: string, connectRequest: boolean) {
  if (connectRequest && !/^(?:\[[a-f0-9:]+\]|[a-z0-9.-]+):\d+$/i.test(raw)) throw failure();
  const url = new URL(connectRequest ? `http://${raw}` : raw);
  if (url.protocol !== "http:" || url.username || url.password || url.hash) throw failure();
  return { url, host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) };
 }
 const server = createServer((req, res) => {
  if (loginOnly) { res.writeHead(403, { Connection: "close" }).end(); return; }
  if (!authorized(req.socket, req.headers["proxy-authorization"])) {
   res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="Pi Claude"', Connection: "close" }).end();
   return;
  }
  void (async () => {
   const { url, host, port } = destination(req.url ?? "", false);
   const socket = await tunnel(host, port, req.socket);
   const headers = { ...req.headers, host: url.host };
   for (const key of [...(req.headers.connection ?? "").split(","), "proxy-authorization", "proxy-connection", "connection", "upgrade", "keep-alive", "transfer-encoding", "te", "trailer"]) delete (headers as typeof req.headers)[key.trim().toLowerCase()];
   const upstream = request({ host, port, method: req.method, path: url.pathname + url.search, headers, createConnection: () => socket }, response => {
    res.writeHead(response.statusCode ?? 502, response.headers);
    response.on("error", () => res.destroy());
    response.pipe(res);
   });
   upstream.on("error", () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
   res.once("close", () => upstream.destroy());
   req.pipe(upstream);
  })().catch(() => res.writeHead(502).end());
 });
 server.on("connection", track);
 server.on("connect", (req, stream, head) => {
  const client = stream as Socket;
  if (!authorized(client, req.headers["proxy-authorization"])) {
   client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Pi Claude"\r\nConnection: close\r\n\r\n');
   return;
  }
  void (async () => {
   const { host, port } = destination(req.url ?? "", true);
   if (loginOnly && port !== 443) throw failure();
   const upstream = await tunnel(host, port, client);
   client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
   if (head.length) upstream.write(head);
   upstream.once("close", () => client.destroy());
   client.pipe(upstream).pipe(client);
  })().catch(() => client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
 });
 server.listen(0, "127.0.0.1");
 await once(server, "listening");
 const address = server.address();
 if (!address || typeof address === "string") { server.close(); throw failure(); }
 server.unref();
 return { url: `http://${loginOnly ? "" : `pia:${token}@`}127.0.0.1:${address.port}`, close() {
  if (closed) return;
  closed = true;
  server.close();
  for (const socket of sockets) socket.destroy();
 } };
}
