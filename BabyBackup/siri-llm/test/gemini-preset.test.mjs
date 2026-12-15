import assert from "node:assert/strict";
import { test } from "node:test";
import { renderLoon } from "../src/module.mjs";
import { checkGeminiPreset, makeGeminiPreset } from "../tools/make-gemini-preset.mjs";

/** Gemini 预设（tools/make-gemini-preset.mjs）：从刚生成的 Loon 插件变换出来，再用它自己的自检核对 */
const source = renderLoon({ date: "2026-12-15 00:00:00", scriptBase: "https://raw.githubusercontent.com/me/repo/master/dist" });
const lineOf = (text, name) => text.split("\n").find(line => line.startsWith(`${name} = `));

test("Gemini 预设：思考强度默认 xhigh；Timeout 是 90，说明里补上本预设的值；密钥留空；自检通过", () => {
	const preset = makeGeminiPreset(source);
	checkGeminiPreset(source, preset);
	assert.match(lineOf(preset, "ReasoningEffort"), /^ReasoningEffort = input,"xhigh",tag=\[通用\] 思考强度,desc=/);
	assert.ok(lineOf(preset, "Timeout").startsWith('Timeout = input,"90",tag=[通用] 最多等多少秒,desc='));
	assert.ok(lineOf(preset, "Timeout").endsWith("范围 10 到 110，默认 60，本预设为 90。"));
	assert.ok(lineOf(preset, "GeminiKey").startsWith('GeminiKey = input,"",'));
	assert.equal(lineOf(preset, "MaxTokens"), lineOf(source, "MaxTokens"), "别的参数不动");
});

test("Gemini 预设：上游的格式变了（找不到要改的那一项）就报错，不悄悄生成；自检能发现改错的预设", () => {
	assert.throws(() => makeGeminiPreset(source.replace(/^ReasoningEffort = .*\n/m, "")), /\[Argument\] ReasoningEffort：应恰好匹配 1 处，实际 0 处/);
	assert.throws(() => makeGeminiPreset(source.replace("默认 60。", "默认 45。")), /\[Argument\] Timeout 的说明：应恰好匹配 1 处，实际 0 处/);
	const preset = makeGeminiPreset(source);
	assert.throws(() => checkGeminiPreset(source, preset.replace('ReasoningEffort = input,"xhigh"', 'ReasoningEffort = input,"high"')), /自检失败：ReasoningEffort = input,"xhigh" 应恰好出现 1 次/);
	assert.throws(() => checkGeminiPreset(source, preset.replace("默认 60，本预设为 90。", "默认 60。")), /自检失败：Timeout 的说明/);
});
