/** 候选永远不覆盖运行树。HTTP 不能指定仓库、命令或自检探针。 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { config } from "../config.ts";
import { db, now, uid } from "../db.ts";
import { SECRET_RE } from "../memory/index.ts";
import { append, atomic, emitOneAgentEvent } from "./events.ts";
import { conflict, flag, homeConfig, HomeError, required } from "./home.ts";

export const IMMUTABLE_CORE_RULES = Object.freeze([
	"packages/server/src/routes/common.ts","packages/server/src/secrets.ts","packages/server/src/skill-intel.ts",
	"packages/server/src/agent-runtime/extensions.ts","packages/server/src/one-agent/home.ts","packages/server/src/one-agent/schema.ts",
	"packages/server/src/one-agent/private-work.ts","packages/server/src/one-agent/self-improve.ts",
	"packages/ext-approval/","packages/ext-sandbox/","node_modules/","package-lock.json","packages/server/package.json",
	"apps/web/package.json","packages/server/src/pi-adapter/compat.json","scripts/check/",".githooks/",
	"packages/server/src/auth.ts","packages/server/src/requests.ts","packages/server/src/guard.ts","packages/server/src/main.ts",
	"packages/server/src/one-agent/execution.ts","packages/server/src/one-agent/inbox.ts","packages/server/src/routes/one-agent.ts",
	"packages/server/src/http.ts","packages/server/src/config.ts","packages/server/src/db.ts","packages/server/test/setup.ts",
	"packages/server/src/one-agent/evolution.ts","packages/server/src/one-agent/memory-bridge.ts","packages/server/src/one-agent/habits.ts",
	"packages/server/src/one-agent/work-view.ts","packages/server/src/one-agent/segments.ts","packages/server/src/one-agent/events.ts",
	"packages/shared/src/hard-guard.ts","package.json",".git/",".npmrc",".gitattributes",".gitmodules",
]);
const root = resolve(import.meta.dirname,"../../../..");
const sha = (text:string) => createHash("sha256").update(text).digest("hex");
function denied():never { throw new HomeError("补丁触及受保护路径或超出申报范围。",403,"immutable_core_protected"); }
function checkPath(base:string,name:string) {
	if (typeof name !== "string" || name.length>350 || !/^[\p{L}\p{N}_@./-]+$/u.test(name) ||
		name.includes("..") || name.normalize("NFKC")!==name) denied();
	const lower = name.toLowerCase(), parts = lower.split("/");
	if (parts.some(p => !p || p.endsWith(".") || /^(?:\.git.*|node_modules|\.npmrc|package(?:-lock)?\.json|npm-shrinkwrap\.json)$/.test(p))) denied();
	if (IMMUTABLE_CORE_RULES.some(rule => rule.endsWith("/") ? (lower+"/").startsWith(rule) : rule===lower)) denied();
	let path = base;
	for (const part of name.split("/")) {
		path = join(path,part);
		const stat = lstatSync(path,{throwIfNoEntry:false});
		if (stat && (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()))) denied();
	}
}

/** 只接收单路径的文本 unified diff。禁止重命名、复制、模式切换、链接和 Git 的带引号转义路径。 */
function validate(base:string,files:string[],diff:string) {
	if (!Array.isArray(files) || files.length<1 || files.length>8) throw new HomeError("请申报 1 至 8 个文件。");
	for (const f of files) checkPath(base,f);
	if (new Set(files.map(f => f.toLowerCase())).size!==files.length) denied();
	if (typeof diff!=="string" || !diff.trim() || diff.length>512_000) throw new HomeError("请提交有效的文本补丁。");
	if (diff.includes("\0") || SECRET_RE.test(diff) || /^(?:rename |copy |old mode|new mode|similarity |dissimilarity |GIT binary|Binary files|(?:new file|deleted file) mode (?!100644)|index .+ (?:120000|160000))/m.test(diff)) denied();
	const seen = new Set<string>();
	let header:string|undefined, from:string|undefined;
	function declared(path:string) {
		if (!files.includes(path)) denied();
		return path;
	}
	for (const line of diff.split(/\r?\n/)) {
		if (/^diff\s/.test(line)) {
			const m = line.match(/^diff --git a\/(\S+) b\/(\S+)$/);
			if (!m || m[1]!==m[2] || header || from) denied();
			header = declared(m[1]);
		} else if (/^---\s/.test(line)) {
			if (from) denied();
			from = line==="--- /dev/null" ? "/dev/null" : declared(line.match(/^--- a\/(\S+)(?:\t.*)?$/)?.[1] ?? "");
			if (header && from!=="/dev/null" && header!==from) denied();
		} else if (/^\+\+\+\s/.test(line)) {
			if (!from) denied();
			const to = line==="+++ /dev/null" ? from : declared(line.match(/^\+\+\+ b\/(\S+)(?:\t.*)?$/)?.[1] ?? "");
			if ((from!=="/dev/null" && from!==to) || (header && header!==to) || seen.has(to)) denied();
			seen.add(declared(to));
			header = from = undefined;
		}
	}
	if (header || from || seen.size!==files.length) denied();
}

interface Proposal { title:string; problem:string; diagnosis:string; targetFiles:string[]; patchDiff:string; repoRoot?:string }
type Step = { name:string; exitCode:number; log:string };
type Report = { ok:boolean; exitCode:number; baseHead:string; patchSha256:string; steps:Step[]; verifiedAt:number };
type Patch = Proposal & {
	id:string; createdAt:number; updatedAt:number; verificationReport:Report|null; snapshotRef:string|null;
	status:"proposed"|"verified"|"rejected"|"applied_staged"|"rolled_back";
	healthCheckStatus:"pending_health_check"|"healthy"|"failed_auto_rolled_back"|"rolled_back"|null;
	lastRollbackReason:string|null; healthDetail?:string;
};
function read(row:Record<string,unknown>):Patch {
	return { ...JSON.parse(String(row.proposal)),id:row.id,status:row.status,snapshotRef:row.snapshot_ref,createdAt:row.created_at };
}
function get(id:string) {
	const row = db.prepare("SELECT * FROM one_agent_self_patches WHERE id=?").get(id);
	if (!row) throw new HomeError("找不到该补丁。",404);
	return read(row);
}
function view({repoRoot:_repoRoot,...rest}:Patch) { return rest; }
export function selfPatches() {
	return db.prepare("SELECT * FROM one_agent_self_patches ORDER BY created_at DESC,rowid DESC").all().map(r => view(read(r)));
}
function persist(p:Patch) {
	p.updatedAt = now();
	db.prepare(`INSERT INTO one_agent_self_patches(id,proposal,status,snapshot_ref,created_at) VALUES(?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET proposal=excluded.proposal,status=excluded.status,snapshot_ref=excluded.snapshot_ref`)
		.run(p.id,JSON.stringify(p),p.status,p.snapshotRef,p.createdAt);
	emitOneAgentEvent("self_patch.changed",{id:p.id,status:p.status,healthCheckStatus:p.healthCheckStatus});
	return view(p);
}
function repository(repoRoot?:string) {
	if (repoRoot===undefined) return root;
	// 仅离线测试允许替换仓库和命令；路由也不透传这两项。
	if (!config.mock || process.env.PIA_OFFLINE!=="1") denied();
	const dir = realpathSync(repoRoot);
	if (!dir.startsWith(realpathSync(tmpdir())+sep) || !lstatSync(join(dir,".git"),{throwIfNoEntry:false})?.isDirectory()) denied();
	return dir;
}
export function proposeSelfPatch(input:Proposal) {
	const {repoRoot,patchDiff,targetFiles} = input;
	validate(repository(repoRoot),targetFiles,patchDiff);
	const title = required(input.title,200), problem = required(input.problem,3000), diagnosis = required(input.diagnosis,5000);
	if (SECRET_RE.test([title,problem,diagnosis].join("\n"))) denied();
	const t = now();
	return atomic(() => persist({
		title,problem,diagnosis,targetFiles,patchDiff,repoRoot,id:uid("patch"),createdAt:t,updatedAt:t,status:"proposed",
		verificationReport:null,snapshotRef:null,healthCheckStatus:null,lastRollbackReason:null,
	}));
}

type Command = string[] | {command:string;args?:string[]};
interface VerificationOptions { repoRoot?:string; commands?:Command[] }
const verifying = new Set<string>();
function concise(text:string) {
	return SECRET_RE.test(text) ? "输出含敏感信息，已隐藏。" : text.replace(/[\u0000-\u0008\u001b]/g,"").trim().slice(-1500);
}
async function verify(p:Patch,opts:VerificationOptions):Promise<Report> {
	const base = repository(opts.repoRoot ?? p.repoRoot);
	if (opts.commands && (!p.repoRoot && !opts.repoRoot || !opts.commands.length)) denied();
	const steps:Step[] = [];
	const scratch = realpathSync(mkdtempSync(join(tmpdir(),"oa-verify-")));
	const tree = join(scratch,"tree"), patch = join(scratch,"candidate.diff");
	const env:NodeJS.ProcessEnv = {
		PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, HOME:scratch, TMPDIR:scratch, TEMP:scratch, TMP:scratch,
		GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:join(scratch,"empty"),GIT_TERMINAL_PROMPT:"0",
		PIA_MOCK:"1",PIA_OFFLINE:"1",PIA_DATA_DIR:join(scratch,"data"),PIA_WORKSPACE:join(scratch,"workspace"),CI:"1",
	};
	function run(name:string,cwd:string,argv:string[],extra?:NodeJS.ProcessEnv) {
		return new Promise<string>((ok,fail) => {
			const [bin,...args] = argv;
			execFile(bin,args,{cwd,encoding:"utf8",env:{...env,...extra},timeout:180_000,maxBuffer:2<<20,killSignal:"SIGKILL"},
				(err,stdout,stderr) => {
					const exitCode = err ? typeof err.code==="number" ? err.code : -1 : 0;
					steps.push({name,exitCode,log:!err && bin==="git" ? "" : concise([stdout,stderr,err && !stderr ? err.message : ""].join("\n"))});
					if (err) fail(new Error(name+" 未通过")); else ok(stdout);
				});
		});
	}
	const git = (cwd:string,...args:string[]) => run("git "+args.slice(0,2).join(" "),cwd,
		["git","-c","core.hooksPath="+join(scratch,"no-hooks"),"-c","core.fsmonitor=false",...args]);
	let baseHead = "", added = false;
	const container = "oa-check-"+uid("v");
	function failure(e:unknown) {
		if (steps.at(-1)?.exitCode===0 || !steps.length)
			steps.push({name:"安全与完整性核验",exitCode:1,log:concise(e instanceof Error ? e.message : "校验失败")});
	}
	try {
		validate(base,p.targetFiles,p.patchDiff);
		if (realpathSync((await git(base,"rev-parse","--show-toplevel")).trim()) !== realpathSync(base)) denied();
		baseHead = (await git(base,"rev-parse","--verify","HEAD")).trim();
		if (!/^[a-f0-9]{40,64}$/.test(baseHead)) denied();
		writeFileSync(patch,p.patchDiff,{flag:"wx",mode:0o600});
		await git(base,"worktree","add","--detach",tree,baseHead);
		added = true;
		validate(tree,p.targetFiles,p.patchDiff);
		const names = (await git(tree,"apply","--numstat","-z",patch)).split("\0").filter(Boolean).map(s => s.split("\t")[2]);
		function compare(actual:string[]) {
			if (actual.length!==p.targetFiles.length || p.targetFiles.some(f => !actual.includes(f))) denied();
		}
		compare(names);
		await git(tree,"apply","--check","--whitespace=error-all",patch);
		await git(tree,"apply","--whitespace=error-all",patch);
		const inspect = async () => {
			await git(tree,"diff","--check");
			const changed = await git(tree,"diff","--name-only","--no-renames","-z","HEAD");
			const untracked = await git(tree,"ls-files","--others","-z");
			compare((changed+untracked).split("\0").filter(Boolean));
			const hashes = p.targetFiles.map(name => {
				checkPath(tree,name);
				const file = join(tree,name), st = lstatSync(file,{throwIfNoEntry:false});
				if (!st) return null; // 删除普通文件
				if (!st.isFile() || st.size>2<<20) denied();
				const source = readFileSync(file,"utf8");
				if (source.includes("\0") || SECRET_RE.test(source)) denied();
				if (source.split(/\r?\n/).length-Number(source.endsWith("\n"))>600) throw new Error(name+" 超过 600 行");
				return sha(source);
			});
			return JSON.stringify(hashes);
		};
		const before = await inspect();
		if (opts.commands) {
			for (const [i,cmd] of opts.commands.entries())
				await run("隔离校验 "+(i+1),tree,Array.isArray(cmd) ? cmd : [cmd.command,...cmd.args ?? []]);
		} else {
			// 静态脚本受保护，不允许 npx 联网或跳过重复检测。候选代码只在只读、断网容器中运行。
			await run("静态检查",tree,[process.execPath,"scripts/check/index.mjs"],{
				npm_config_offline:"true",npm_config_ignore_scripts:"true",
				npm_config_cache:process.env.npm_config_cache ?? join(process.env.HOME ?? scratch,".npm"),
			});
			const tests = readdirSync(join(tree,"packages/server/test")).filter(f => /^(one-agent-.*|memory-.*|skill-intel)\.test\.ts$/.test(f));
			if (!tests.length) throw new Error("隔离副本缺少目标测试。");
			await run("隔离目标单测",tree,["docker","run","--name",container,"--pull=never","--rm","--network=none","--read-only","--cap-drop=ALL",
				"--security-opt=no-new-privileges","--pids-limit=128","--memory=2g","--tmpfs","/tmp:rw,exec,size=512m",
				"--mount","type=bind,src="+tree+",dst=/repo,readonly","--mount","type=bind,src="+join(base,"node_modules")+",dst=/repo/node_modules,readonly",
				"-w","/repo/packages/server","-e","HOME=/tmp","-e","PIA_OFFLINE=1","-e","PIA_MOCK=1","node:24-bookworm","node",
				"--import","tsx","--import","./test/setup.ts","--test","--test-concurrency=1",...tests.map(f=>"test/"+f)]);
		}
		if (before!==await inspect()) throw new Error("门禁期间候选文件发生变化。");
	} catch (e) { failure(e); }
	finally {
		// 超时时 docker 客户端可能先于容器退出。仅清理本次随机命名的容器。
		if (steps.at(-1)?.name==="隔离目标单测" && steps.at(-1)?.exitCode===-1) {
			try { await run("终止超时隔离容器",scratch,["docker","rm","-f",container]); } catch (e) { failure(e); }
		}
		try {
			if (added || lstatSync(join(tree,".git"),{throwIfNoEntry:false})) {
				try { await git(base,"worktree","remove","--force",tree); }
				catch { await git(base,"worktree","remove","--force","--force",tree); }
			}
		} catch (e) { failure(e); }
		try { rmSync(scratch,{recursive:true,force:true}); } catch (e) { failure(e); }
	}
	const exitCode = steps.find(s => s.exitCode!==0)?.exitCode ?? 0;
	return {ok:exitCode===0,exitCode,baseHead,patchSha256:sha(p.patchDiff),steps,verifiedAt:now()};
}
export async function verifySelfPatch(id:string,opts:VerificationOptions={}) {
	const p = get(id);
	if (p.status!=="proposed" || verifying.has(id)) conflict("该补丁已验证或验证中。");
	verifying.add(id);
	try {
		const report = await verify(p,opts);
		return atomic(() => {
			const current = get(id);
			if (current.status!=="proposed" || JSON.stringify(current)!==JSON.stringify(p)) conflict();
			current.verificationReport = report;
			current.status = report.ok ? "verified" : "rejected";
			current.repoRoot = opts.repoRoot ?? p.repoRoot;
			return persist(current);
		});
	} finally { verifying.delete(id); }
}

const slot = () => db.prepare("SELECT * FROM one_agent_guardian WHERE id=1").get()!;
export function guardianStatus() {
	const s = slot();
	return {
		healthy:!s.active_id || get(String(s.active_id)).healthCheckStatus==="healthy",
		activeSnapshotRef:s.active_snapshot_ref,lastCheckAt:s.last_check_at,lastRollbackReason:s.last_rollback_reason,
	};
}
function guardianDir() {
	const dir = join(config.dataDir,"one-agent-guardian");
	mkdirSync(dir,{recursive:true,mode:0o700});
	if (lstatSync(dir).isSymbolicLink()) denied();
	return dir;
}
function archive(p:Patch) {
	const report = p.verificationReport;
	if (!report?.ok || !report.baseHead || report.patchSha256!==sha(p.patchDiff)) conflict("校验凭据已失效。");
	const text = JSON.stringify({id:p.id,baseHead:report.baseHead,patchSha256:report.patchSha256,patchDiff:p.patchDiff,
		targetFiles:p.targetFiles,verifiedAt:report.verifiedAt,state:"pending_health_check"});
	const ref = sha(text)+".json";
	return {text,ref,path:join(guardianDir(),ref)};
}
function intact(p:Patch) {
	try {
		const a = archive(p), stat = lstatSync(a.path);
		return a.ref===p.snapshotRef && stat.isFile() && stat.nlink===1 && stat.size===Buffer.byteLength(a.text)
			&& readFileSync(a.path,"utf8")===a.text;
	} catch { return false; }
}
export function applySelfPatch(id:string,opts:{confirmToken?:unknown}={}) {
	return atomic(() => {
		const p = get(id);
		if (p.status!=="verified" || opts.confirmToken!==true) conflict("需要验证通过并由本人明确确认。","confirmation_required");
		if (slot().active_id) conflict("已有生效槽位，请先回滚。");
		const base = repository(p.repoRoot);
		validate(base,p.targetFiles,p.patchDiff);
		const a = archive(p);
		let head:string;
		try {
			head = execFileSync("git",["rev-parse","--verify","HEAD"],{cwd:base,timeout:3000,encoding:"utf8",env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}}).trim();
		} catch { conflict("无法核实原基准版本。"); }
		if (head!==p.verificationReport!.baseHead) conflict("源码基准已变化，请重新提案。");
		// 内容寻址 + 独占创建 + 持久化；SQLite 单行槽位是唯一启动指针，孤立归档不会生效。
		p.snapshotRef = a.ref;
		if (!intact(p)) writeFileSync(a.path,a.text,{mode:0o400,flag:"wx",flush:true});
		if (!intact(p)) conflict("候选归档校验失败。");
		p.status = "applied_staged";
		p.healthCheckStatus = "pending_health_check";
		db.prepare("UPDATE one_agent_guardian SET active_id=?,active_snapshot_ref=?,restored_head=NULL WHERE id=1").run(id,a.ref);
		return persist(p);
	});
}
function activePatch(id:string) {
	const p = get(id), s = slot();
	if (p.status!=="applied_staged" || s.active_id!==id || s.active_snapshot_ref!==p.snapshotRef) conflict("该候选不在生效槽位。");
	return p;
}
/** 基准树从未被改写，恢复动作是原子撤销候选指针，退回归档绑定的原始 HEAD，不运行补丁中的任何脚本。 */
function restore(p:Patch,reason:string,automatic:boolean) {
	const detail = concise(reason);
	p.status = "rolled_back";
	p.healthCheckStatus = automatic ? "failed_auto_rolled_back" : "rolled_back";
	p.lastRollbackReason = detail;
	db.prepare(`UPDATE one_agent_guardian SET active_id=NULL,active_snapshot_ref=NULL,restored_head=?,
		last_check_at=CASE WHEN ? THEN ? ELSE last_check_at END,last_rollback_reason=? WHERE id=1`)
		.run(p.verificationReport!.baseHead,+automatic,now(),detail);
	if (homeConfig().conversationId) append("system",(automatic ? "启动自检失败，已自动回滚：" : "已手动回滚：")+p.title+"。"+detail,
		{kind:"self_patch.rolled_back",patchId:p.id,snapshotRef:p.snapshotRef});
	emitOneAgentEvent("self_patch.rolled_back",{id:p.id,snapshotRef:p.snapshotRef,automatic,reason:detail});
	return persist(p);
}
export function rollbackSelfPatch(id:string,reason?:unknown) {
	return atomic(() => restore(activePatch(id),reason===undefined ? "用户请求回滚" : required(reason,500),false));
}
export function runGuardianHealthCheck(id:string,input:{healthy:unknown;detail?:unknown}) {
	return atomic(() => {
		const p = activePatch(id);
		if (p.healthCheckStatus!=="pending_health_check") conflict("该候选已经完成自检。");
		const healthy = flag(input.healthy);
		const detail = typeof input.detail==="string" ? concise(input.detail.slice(0,500)) : "";
		if (!intact(p)) return restore(p,"候选归档缺失或校验不一致。",true);
		if (!healthy) return restore(p,detail || "启动健康检查未通过。",true);
		p.healthCheckStatus = "healthy";
		p.healthDetail = detail;
		db.prepare("UPDATE one_agent_guardian SET last_check_at=? WHERE id=1").run(now());
		return persist(p);
	});
}
type ProbeResult = boolean | {healthy:boolean;detail?:string};
export async function guardianStartupSelfCheck(probeFn:(snapshotRef:string)=>ProbeResult|Promise<ProbeResult>,timeoutMs=3000) {
	const id = slot().active_id;
	if (typeof id!=="string") return;
	const p = activePatch(id);
	if (p.healthCheckStatus!=="pending_health_check") return;
	let timer:ReturnType<typeof setTimeout>|undefined;
	let result:ProbeResult;
	try {
		if (!intact(p)) throw new Error("归档校验失败");
		result = await Promise.race([
			Promise.resolve().then(() => probeFn(p.snapshotRef!)),
			new Promise<never>((_,reject) => { timer=setTimeout(() => reject(new Error("启动自检超时")),timeoutMs); }),
		]);
	} catch (e) {
		result = {healthy:false,detail:e instanceof Error ? e.message : "启动自检异常"};
	} finally { clearTimeout(timer); }
	// 手动回滚、另一轮自检或换槽已先完成：迟到探针无权再写。
	if (slot().active_id!==id || get(id).healthCheckStatus!=="pending_health_check") return;
	return runGuardianHealthCheck(id,{healthy:result===true || (!!result && typeof result==="object" && result.healthy===true),
		detail:result && typeof result==="object" ? result.detail : undefined});
}
