import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { escapeRegExp, splitHighlightSegments, splitSearchTerms } from "../src/search-highlight.ts";

// ChatHistorySearch 在 Node tsx 环境下需要 React 与最小 localStorage 桩，不碰浏览器或服务端。
const storageStub = {
	getItem: () => null,
	setItem: () => {},
	removeItem: () => {},
	clear: () => {},
};
Object.assign(globalThis, {
	React,
	...("localStorage" in globalThis ? {} : { localStorage: storageStub }),
});
const { HighlightedSnippet } = await import("../src/components/ChatHistorySearch.tsx");

test("splitSearchTerms：单词、半角/全角/制表符多词拆分与去重", () => {
	assert.deepEqual(splitSearchTerms(""), []);
	assert.deepEqual(splitSearchTerms("   \u3000\t\n "), []);
	assert.deepEqual(splitSearchTerms("内存"), ["内存"]);
	assert.deepEqual(splitSearchTerms("  内存\u3000  泄漏 \t crash\u3000\u3000内存  CRASH "), [
		"内存",
		"泄漏",
		"crash",
	]);
});

test("splitHighlightSegments：单词与多词匹配、大小写不敏感且保留原文大小写", () => {
	assert.deepEqual(splitHighlightSegments("检查 Memory 与 memory 占用", "MEMORY"), [
		{ text: "检查 ", match: false },
		{ text: "Memory", match: true },
		{ text: " 与 ", match: false },
		{ text: "memory", match: true },
		{ text: " 占用", match: false },
	]);
	assert.deepEqual(splitHighlightSegments("周四提交 Release 清单\u3000Milestone 01", "milestone\u3000release"), [
		{ text: "周四提交 ", match: false },
		{ text: "Release", match: true },
		{ text: " 清单\u3000", match: false },
		{ text: "Milestone", match: true },
		{ text: " 01", match: false },
	]);
});

test("splitHighlightSegments：包含词与重叠词按长词优先 + 位置靠前优先无重叠切分", () => {
	assert.deepEqual(splitHighlightSegments("发现内存泄漏与内存峰值", "内存 内存泄漏"), [
		{ text: "发现", match: false },
		{ text: "内存泄漏", match: true },
		{ text: "与", match: false },
		{ text: "内存", match: true },
		{ text: "峰值", match: false },
	]);
	assert.deepEqual(splitHighlightSegments("xabcd", "xa abcd"), [
		{ text: "x", match: false },
		{ text: "abcd", match: true },
	]);
	assert.deepEqual(splitHighlightSegments("abcd", "abc bcd"), [
		{ text: "abc", match: true },
		{ text: "d", match: false },
	]);
	assert.deepEqual(splitHighlightSegments("baaa", "ba aa"), [
		{ text: "ba", match: true },
		{ text: "aa", match: true },
	]);
});

test("splitHighlightSegments：正则特殊字符按字面量转义，不误当元字符匹配", () => {
	const special = ".*+?^$()[]{}|\\";
	assert.equal(escapeRegExp(special), "\\.\\*\\+\\?\\^\\$\\(\\)\\[\\]\\{\\}\\|\\\\");
	assert.deepEqual(splitHighlightSegments("任意文本 a+b (foo)[1]{2}|\\^$.*? 结束", "(foo)[1]{2}|\\^$.*? a+b"), [
		{ text: "任意文本 ", match: false },
		{ text: "a+b", match: true },
		{ text: " ", match: false },
		{ text: "(foo)[1]{2}|\\^$.*?", match: true },
		{ text: " 结束", match: false },
	]);
	assert.deepEqual(splitHighlightSegments("abc", "a.c"), [{ text: "abc", match: false }]);
});

test("splitHighlightSegments：无命中、空输入与异长小写字符安全退回原文本", () => {
	assert.deepEqual(splitHighlightSegments("", "关键词"), []);
	assert.deepEqual(splitHighlightSegments("原始摘要内容", ""), [{ text: "原始摘要内容", match: false }]);
	assert.deepEqual(splitHighlightSegments("原始摘要内容", "   \u3000 "), [{ text: "原始摘要内容", match: false }]);
	assert.deepEqual(splitHighlightSegments("原始摘要内容", "未命中"), [{ text: "原始摘要内容", match: false }]);
	assert.deepEqual(splitHighlightSegments("İstanbul foo", "foo"), [
		{ text: "İstanbul ", match: false },
		{ text: "foo", match: true },
	]);
});

test("HighlightedSnippet：渲染语义 <mark> 标签，转义危险 HTML 且无输入时不变形", () => {
	const xssHtml = renderToStaticMarkup(
		React.createElement(HighlightedSnippet, {
			text: "<script>alert(1)</script> 内存泄漏",
			terms: ["<script>", "内存泄漏"],
		}),
	);
	assert.match(xssHtml, /<mark[^>]*>&lt;script&gt;<\/mark>/);
	assert.match(xssHtml, /<mark[^>]*>内存泄漏<\/mark>/);
	assert.doesNotMatch(xssHtml, /<script>/);

	const plainHtml = renderToStaticMarkup(
		React.createElement(HighlightedSnippet, {
			text: "未命中摘要",
			terms: [],
		}),
	);
	assert.doesNotMatch(plainHtml, /<mark/);
	assert.match(plainHtml, /未命中摘要/);
});
