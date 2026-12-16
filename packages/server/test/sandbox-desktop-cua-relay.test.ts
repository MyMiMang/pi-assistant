import "./setup.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CUA_DRIVER_ENV } from "@pi-assistant/ext-computer";
import { DAEMON_BINARY_NAME } from "../src/host-control-reap.ts";

// 真中继 + 真 stdio 管道。仅替换临时目录、握手超时和子进程入口，PATH 为空也不可能启动本机驱动。
const source = readFileSync(new URL("../../sandbox-desktop/pia-cua-mcp", import.meta.url), "utf8");
const child = String.raw`
import sys,json,os,time
from pathlib import Path
sock=sys.argv[-1]
for line in sys.stdin:
    m=json.loads(line)
    with open("calls","a") as f:
        print(json.dumps([sock,m["method"],m.get("id")]),file=f,flush=True)
    if "id" not in m: continue
    result={"socket":sock,"env":{k:os.getenv(k) for k in json.loads(os.environ["ENV_KEYS"])}}
    mode=m.get("params",{}).get("mode")
    if mode=="hold": continue
    if mode=="crash": sys.exit(13)
    if mode=="bad": print("not json",flush=True); continue
    if m["method"]=="initialize" and "slow" in sock: time.sleep(10)
    print(json.dumps({"jsonrpc":"2.0","id":m["id"],"result":result}),flush=True)
`;

const harness = String.raw`
import sys,os,subprocess,socket,json,threading,queue
from pathlib import Path
sockets=[]
def start(k):
    # 相对路径避免 macOS Unix socket 的 104 字节限制。
    name="cua-"+k+".sock"
    s=socket.socket(socket.AF_UNIX)
    s.bind(name); sockets.append(s)
def assign(k): Path("agent-A").write_text(k)
def history(): return [json.loads(x) for x in Path("calls").read_text().splitlines()]
def sent(rid): return [x for x in history() if x[-1]==rid]
def rpc(rid,method="tools/call",mode="ok"):
    p.stdin.write(json.dumps({"id":rid,"jsonrpc":"2.0","method":method,"params":{"mode":mode}})+"\n")
    p.stdin.flush()
def receive():
    result=q.get(timeout=4)
    assert result is not None, "relay exited"
    return result
def answer(rid):
    res=receive()
    assert res["id"]==rid,res
    return res
start("main")
p=subprocess.Popen([sys.executable,"-B","relay.py","A"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,
                   env={**os.environ,"PATH":""})
q=queue.Queue()
def pump():
    for line in p.stdout: q.put(json.loads(line))
    q.put(None)
threading.Thread(target=pump,daemon=True).start()
try:
    rpc(1,"initialize")
    r=answer(1)["result"]
    assert r["env"]==json.loads(os.environ["ENV_VALUES"]),r
    assert r["socket"].endswith("cua-main.sock")
    exec(sys.argv[1])
    print("ok")
finally:
    p.stdin.close()
    p.wait(timeout=4)
    assert p.returncode==0
    for s in sockets: s.close()
`;

function run(scenario: string, broken = "") {
	const root = mkdtempSync(join(tmpdir(), "pia-relay-"));
	try {
		const exec = '["' + DAEMON_BINARY_NAME + '", "mcp",';
		assert.ok(source.includes(exec) && source.includes("inner.ready.wait(30)"));
		let relay = source.replace(exec, '[sys.executable, "-B", "child.py",')
			.replace('"/tmp/pia-screens"', '"."').replace('"/tmp/cua-', '"./cua-')
			.replace("inner.ready.wait(30)", "inner.ready.wait(0.8)");
		if (broken) {
			// 真实管道写失败；仅第一次命中，记录调用次数，不依赖 EOF 与 write 哪个先抢到锁。
			const needle = "self.p.stdin.write(line)";
			assert.ok(relay.includes(needle));
			relay = relay.replace(needle, [
				"if obj.get('method') == " + JSON.stringify(broken) + ":",
				"    import pathlib",
				"    f = pathlib.Path('attempts')",
				"    first = not f.exists()",
				"    with f.open('a') as log: print('attempt',file=log)",
				"    if first:",
				"        r,w = os.pipe()",
				"        os.close(r)",
				"        try: os.write(w, b'test')",
				"        finally: os.close(w)",
				needle,
			].join("\n            "));
		}
		writeFileSync(join(root, "relay.py"), relay);
		writeFileSync(join(root, "child.py"), child);
		const env = Object.fromEntries(Object.keys(CUA_DRIVER_ENV).map((k) => [k, "unsafe"]));
		const stdout = execFileSync("python3", ["-B", "-c", harness, scenario], {
			cwd: root, timeout: 15_000, encoding: "utf8",
			env: { ...process.env, ...env, ENV_KEYS: JSON.stringify(Object.keys(env)), ENV_VALUES: JSON.stringify(CUA_DRIVER_ENV) },
		});
		assert.equal(stdout.trim(), "ok");
	} finally { rmSync(root, { recursive: true, force: true }); }
}

test("中继：明确分屏但 socket 缺失、非法屏幕键均拒绝，不发往主屏", () => run( `
for i,key in enumerate(["s-A","../escape",""],2):
    assign(key)
    rpc(i)
    assert "error" in answer(i)
    assert not sent(i)
start("s-A"); assign("s-A")
rpc(6)
assert answer(6)["result"]["socket"].endswith("cua-s-A.sock")
`));

test("中继：子进程 EOF/坏包必须结清所有在途 id；写操作不盲目重放，后续只读可恢复", () => run(`
rpc(2,mode="hold"); rpc(3,mode="crash")
errors=[receive(),receive()]
assert {r["id"] for r in errors}=={2,3} and all("重新观察" in r["error"]["message"] for r in errors)
rpc(4,"tools/list")
assert "result" in answer(4)
rpc(5,mode="bad")
assert "error" in answer(5)
assert all(len(sent(i))==1 for i in (2,3,4,5))
`));

test("中继：切屏旧请求立刻收到错误，内部重新握手超时不发送业务，下一次可恢复", () => run(`
rpc(2,mode="hold"); rpc(3,"tools/list")
assert "result" in answer(3)
start("s-A"); assign("s-A"); rpc(4)
assert "error" in answer(2)
assert answer(4)["result"]["socket"].endswith("cua-s-A.sock")
start("slow"); assign("slow"); rpc(5)
assert "握手" in answer(5)["error"]["message"] and not sent(5)
assign("main"); rpc(6,"resources/list")
assert "result" in answer(6)
`));

test("中继：BrokenPipe 只读列表恰好重试一次，tools/call 写失败一次即停", () => {
	run(`
rpc(2,"tools/list")
assert "result" in answer(2)
assert len(Path("attempts").read_text().splitlines())==2 and len(sent(2))==1
`, "tools/list");
	run(`
rpc(2)
assert "重新观察" in answer(2)["error"]["message"]
assert len(Path("attempts").read_text().splitlines())==1 and not sent(2)
`, "tools/call");
});
