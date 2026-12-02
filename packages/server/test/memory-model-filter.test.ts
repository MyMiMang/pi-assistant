import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterMemoryModels } from "../src/memory/hindsight/model-filter.ts";
import { pickMemoryModel } from "../src/memory/hindsight/settings.ts";

const model = (id: string, provider = "relay") => ({ provider, id, name: id });
test("明确纯生图家族/后缀排除；普通文本、多模态与 Mock 模型保留", () => {
	const image = ["gpt-image-2", "gpt-image-2.6-flare", "GPT-IMAGE-1", "dall-e-3", "imagen4", "flux.1", "sdxl", "stable-diffusion-xl",
		"midjourney-v6", "ideogram/3", "kolors_2", "cogview-4", "wanx-2", "recraft-v3", "seedream-4", "jimeng-3",
		"foo-image", "foo-image-gen", "foo-image-generation"];
	const chat = ["echo", "echo-think", "gpt-5-mini", "gpt-6.1-sol", "claude-sonnet-5", "gemini-3-flash",
		"deepseek-chat", "gpt-4o", "qwen-vl", "fluxion-chat", "unknown", "image-explainer"];
	const kept = filterMemoryModels([...image, ...chat].map((id) => model(id, id.startsWith("echo") ? "mock" : "relay")));
	assert.deepEqual(kept.map((m) => m.id), chat);
	assert.equal(pickMemoryModel(image.map((id) => model(id)), null), null);
	assert.deepEqual(pickMemoryModel([...image, ...chat].map((id) => model(id)), model("gpt-image-2")), modelRef("gpt-5-mini"));
});
function modelRef(id: string, provider = "relay") { return { provider, id }; }

test("按 provider/id 匹配明确能力；chat 优先于生图名字，识图输入不等于生图", () => {
	const list = [model("text-looking"), model("gpt-image-2"), model("text-looking", "other"), { ...model("multimodal"), input: ["text", "image"] }];
	const custom = [{ id: "relay", models: [{ id: "text-looking", capabilities: ["image"] }, { id: "gpt-image-2", capabilities: ["chat", "image"] }] }];
	const before = JSON.stringify([list, custom]);
	const kept = filterMemoryModels(list, custom);
	assert.deepEqual(kept.map((m) => [m.provider, m.id]), [["relay", "gpt-image-2"], ["other", "text-looking"], ["relay", "multimodal"]]);
	assert.deepEqual(pickMemoryModel(kept, modelRef("gpt-image-2")), modelRef("gpt-image-2"), "显式 chat 不被自动挑选的二次过滤误删");
	assert.equal(JSON.stringify([list, custom]), before, "纯函数不修改输入");
});

test("显式主备记忆选择保留但不影响自动挑选，不能跨渠道豁免同名模型", () => {
	const selected = [modelRef("gpt-image-2"), modelRef("image-alias"), modelRef("dall-e-3")];
	const custom = [{ id: "relay", models: [{ id: "image-alias", capabilities: ["image"] }] }];
	const list = ["gpt-image-2", "image-alias", "dall-e-3", "gpt-5-mini"].map((id) => model(id));
	const kept = filterMemoryModels([...list, model("gpt-image-2", "other")], custom, selected);
	assert.deepEqual(kept.map((m) => m.id), list.map((m) => m.id));
	assert.deepEqual(pickMemoryModel(kept, modelRef("gpt-image-2")), modelRef("gpt-5-mini"));
	assert.equal(pickMemoryModel(kept.filter((m) => m.id !== "gpt-5-mini"), null), null);
});
