import { ExternalLink, ImageOff, Link2, WrapText } from "lucide-react";
import { Children, createElement, isValidElement, memo, useCallback, useEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { openImageViewer } from "./ImageViewer";
import { CopyButton } from "./MessageReply";

type HNode = { type?: string; tagName?: string; value?: string; properties?: { className?: string | string[]; "data-code-lang"?: string }; children?: HNode[] };
/** 代码块原文（取 hast 节点里的全部文字，去掉末尾换行），给代码块「复制」按钮用。 */
const nodeText = (n?: HNode): string => (n ? (n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(nodeText).join("")) : "");

function langFromClasses(raw: string | string[] | undefined): string | null {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/\s+/) : [];
	for (const cls of list) {
		const m = /^language-([a-z0-9_+#.-]+)$/i.exec(cls.trim());
		if (m && m[1]) return m[1].toLowerCase();
	}
	return null;
}

/** 在 rehypeHighlight 自动猜测语言之前记录用户显式声明的代码块语言，避免无语言块被误标成 arduino 等。 */
function rehypeMarkCodeLang() {
	const visit = (n?: HNode) => {
		if (!n) return;
		if (n.tagName === "pre") {
			const code = n.children?.find((c) => c.tagName === "code");
			n.properties = { ...(n.properties ?? {}), "data-code-lang": langFromClasses(code?.properties?.className) ?? "code" };
		}
		if (n.children) for (const c of n.children) visit(c);
	};
	return (tree: HNode) => { visit(tree); };
}

/** 从 hast <pre><code> 或 React 子节点的 className 中提取语言短名（缺省为 code）。 */
export function extractCodeLanguage(node?: HNode, children?: ReactNode): string {
	const explicit = node?.properties?.["data-code-lang"];
	if (typeof explicit === "string" && explicit) return explicit;
	const codeChild = node?.children?.find((c) => c.tagName === "code") ?? node?.children?.[0];
	const fromHast = langFromClasses(codeChild?.properties?.className);
	if (fromHast) return fromHast;
	const first = Children.toArray(children)[0];
	if (isValidElement<{ className?: string }>(first)) {
		const fromReact = langFromClasses(first.props.className);
		if (fromReact) return fromReact;
	}
	return "code";
}

/** 单独成段的链接渲染成链接卡片（结果以卡片呈现） */
function LinkCard({ href }: { href: string }) {
	let host = href;
	let path = "";
	try {
		const u = new URL(href);
		host = u.hostname.replace(/^www\./, "");
		path = (u.pathname + u.search).replace(/\/$/, "");
	} catch {
		/* 非法 URL 原样显示 */
	}
	return (
		<a href={href} target="_blank" rel="noreferrer noopener" className="pa-card pa-link-card not-prose my-1.5">
			<span className="pa-file-ic">
				<Link2 className="pa-ic" />
			</span>
			<span className="pa-file-txt">
				<b>{host}</b>
				<small className="truncate">{path || href}</small>
			</span>
			<ExternalLink className="pa-ic text-mut2" />
		</a>
	);
}

/**
 * 宽内容（表格 / 代码块）的局部横向滚动容器。
 * 只在真的溢出时把它变成可聚焦的滚动区（键盘左右键能滚），不溢出时不留多余的 Tab 停靠点；
 * 「能横向滚」的可见提示由 base.css 里常显的横向滚动条给出（macOS 覆盖式滚动条静止会隐藏）。
 */
function HScroll({ as = "div", className, label, children, ...rest }: { as?: "div" | "pre"; className: string; label: string; children?: ReactNode } & Record<string, unknown>) {
	const ref = useRef<HTMLElement | null>(null);
	const [over, setOver] = useState(false);
	const measure = useCallback(() => {
		const el = ref.current;
		if (el) setOver(el.scrollWidth - el.clientWidth > 1);
	}, []);
	useEffect(() => {
		measure();
		const el = ref.current;
		if (!el) return;
		// 容器尺寸变化（拖侧栏 / 转屏）和内容变化（图片加载、字体就绪）都会改变是否溢出
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		const mo = new MutationObserver(measure);
		mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-wrap"] });
		document.fonts?.ready.then(measure, () => {});
		return () => { ro.disconnect(); mo.disconnect(); };
	}, [measure]);
	return createElement(as, {
		ref, className, "data-overflow-x": over ? "1" : undefined,
		...(over ? { tabIndex: 0, role: "region", "aria-label": label } : null),
		...rest,
	}, children);
}

/** 只放行 http/https/mailto 和页内锚点；javascript:/data:/file:/相对路径一律不渲染成链接。 */
const safeHref = (href?: string): string | null => {
	if (!href) return null;
	const raw = href.trim();
	if (raw.startsWith("#")) return raw;
	return /^(https?:|mailto:)/i.test(raw) ? raw : null;
};

/**
 * 正文里的图片。
 * - 默认（聊天）：外链图片直接加载，点击全屏查看（保持原行为）。
 * - blockRemoteImages（文件预览等安全场景）：远端图片不自动加载（不把内网/来源信息发出去），
 *   先显示占位，用户点了才加载。
 */
function MdImage({ src, alt, blockRemote, ...p }: { src?: string; alt?: string; blockRemote?: boolean } & React.ImgHTMLAttributes<HTMLImageElement>) {
	const remote = !!src && /^https?:\/\//i.test(src);
	const [allow, setAllow] = useState(false);
	if (remote && blockRemote && !allow) {
		return (
			<button
				type="button"
				className="pa-card not-prose my-1.5 inline-flex items-center gap-2 px-3 py-2 text-xs text-mut"
				onClick={() => setAllow(true)}
				title={src}
				data-testid="md-remote-image-blocked"
			>
				<ImageOff size={14} /> 外链图片未自动加载，点击加载
			</button>
		);
	}
	return <img {...p} src={src} alt={alt ?? ""} draggable={false} className="h-auto max-w-full cursor-zoom-in" onClick={() => src && openImageViewer({ src, alt: alt ?? "", name: alt || undefined })} />;
}

type MdProps = ComponentProps<typeof ReactMarkdown>;
type CompMap = NonNullable<MdProps["components"]>;

const REMARK_PLUGINS: MdProps["remarkPlugins"] = [remarkGfm];
const REHYPE_PLUGINS_FULL: MdProps["rehypePlugins"] = [rehypeMarkCodeLang, [rehypeHighlight, { ignoreMissing: true, detect: true }]];
const REHYPE_PLUGINS_STREAMING: MdProps["rehypePlugins"] = [rehypeMarkCodeLang, [rehypeHighlight, { ignoreMissing: true, detect: false }]];

const MdLink: CompMap["a"] = ({ node: _n, href, children, ...p }) => {
	const h = safeHref(href);
	// 相对文件引用 / javascript: / data: 等不渲染成可点链接，只显示文字（不访问工作区路径）
	if (!h) return <span {...p}>{children}</span>;
	return (
		<a {...p} href={h} target="_blank" rel="noreferrer noopener">
			{children}
		</a>
	);
};
// 宽表格 / 代码块自己横向滚动，不把整个聊天撑宽（手机上竖滑时整页左右晃）
const MdTable: CompMap["table"] = ({ node: _n, ...p }) => (
	<HScroll className="pa-scroll-x" label="表格，可横向滚动" data-testid="md-table-wrap">
		<table {...p} />
	</HScroll>
);
const MdPre: CompMap["pre"] = function MdPre({ node, className, children, ...p }) {
	const [wrap, setWrap] = useState(false);
	const lang = extractCodeLanguage(node as HNode | undefined, children);
	const codeText = nodeText(node as HNode).replace(/\n$/, "");
	return (
		<div className={`pa-pre-wrap${wrap ? " is-wrap" : ""}`} data-testid="md-code-block" data-wrap={wrap ? "1" : "0"}>
			<div className="pa-code-head" data-testid="code-head">
				<span className="pa-code-lang" data-testid="code-lang">{lang}</span>
				<div className="pa-code-actions">
					<button
						type="button"
						className={`pa-quote-btn pa-code-btn${wrap ? " is-on" : ""}`}
						aria-pressed={wrap}
						onClick={() => setWrap((w) => !w)}
						title={wrap ? "关闭软换行" : "开启软换行"}
						data-testid="code-wrap-btn"
					>
						<WrapText className="pa-ic" />
						<span>{wrap ? "不换行" : "换行"}</span>
					</button>
					<CopyButton text={codeText} title="复制这段" testId="code-copy-btn" className="pa-code-btn" />
				</div>
			</div>
			<HScroll as="pre" className={`${className ?? ""} pa-pre-x`} label="代码块，可横向滚动" data-wrap={wrap ? "1" : undefined} {...p}>
				{children}
			</HScroll>
		</div>
	);
};
const MdParagraph: CompMap["p"] = ({ children, node: _n, ...rest }) => {
	const kids = Children.toArray(children as ReactNode).filter((c) => !(typeof c === "string" && !c.trim()));
	const only = kids.length === 1 && isValidElement(kids[0]) ? (kids[0] as ReactElement<{ href?: string; children?: ReactNode }>) : null;
	const href = only?.props.href;
	if (href && /^https?:\/\//.test(href) && String(Children.toArray(only.props.children).join("")) === href) return <LinkCard href={href} />;
	return <p {...rest}>{children}</p>;
};
const MdImgDefault: CompMap["img"] = ({ node: _n, src, alt, ...p }) => <MdImage {...p} src={src} alt={alt} />;
const MdImgBlocked: CompMap["img"] = ({ node: _n, src, alt, ...p }) => <MdImage {...p} src={src} alt={alt} blockRemote />;

const COMPONENTS_DEFAULT: CompMap = { a: MdLink, table: MdTable, pre: MdPre, p: MdParagraph, img: MdImgDefault };
const COMPONENTS_BLOCK_REMOTE: CompMap = { a: MdLink, table: MdTable, pre: MdPre, p: MdParagraph, img: MdImgBlocked };

export default memo(function Markdown({ text, blockRemoteImages, streaming }: { text: string; blockRemoteImages?: boolean; streaming?: boolean }) {
	return (
		<div className="pa-md prose prose-sm min-w-0 max-w-full break-words [overflow-wrap:anywhere] prose-p:my-1.5 prose-pre:my-2 prose-ul:my-1.5 prose-li:my-0.5 prose-headings:mt-3 prose-headings:mb-1.5">
			<ReactMarkdown
				remarkPlugins={REMARK_PLUGINS}
				rehypePlugins={streaming ? REHYPE_PLUGINS_STREAMING : REHYPE_PLUGINS_FULL}
				components={blockRemoteImages ? COMPONENTS_BLOCK_REMOTE : COMPONENTS_DEFAULT}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
});
