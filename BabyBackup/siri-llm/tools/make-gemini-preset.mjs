import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 从 npm run build 生成的 Loon 插件 Siri.LLM.lpx 变换出「Gemini 预设」Siri.LLM.Gemini.lpx：
 * 默认用 Gemini 对话和画图，只需在 GeminiKey 填密钥。上游的文件和 src/ 都不改，每天同步上游不会冲突。
 *
 * 在 siri-llm 目录下运行：node tools/make-gemini-preset.mjs
 * 每一处替换都必须恰好匹配一次，生成后再读回来自检，任何一步不对都报错并以非 0 退出：
 * 上游改了格式时同步会失败，而不是悄悄生成一个错的预设。
 */

const SOURCE = new URL("../Siri.LLM.lpx", import.meta.url);
const TARGET = new URL("../Siri.LLM.Gemini.lpx", import.meta.url);

const NAME = "Siri 大模型 Gemini 预设";
const CHAT_MODEL = "gemini-4-neon";
const IMAGE_MODEL = "gemini-nano-banana-3";
const DESC_PREFIX = `Gemini 预设：对话 ${CHAT_MODEL}，画图 ${IMAGE_MODEL}，只需在 GeminiKey 填密钥。`;
/** [Argument] 里输入框的新默认值；GeminiKey 明确置空，预设里绝不带密钥 */
const INPUTS = { GeminiKey: "", GeminiModel: CHAT_MODEL, ImageProvider: "gemini", ImageModel: IMAGE_MODEL, Timeout: "90", ReasoningEffort: "xhigh" };
/** Timeout 说明的结尾：上游写的是插件本身的默认值，预设里补上自己的 */
const TIMEOUT_NOTE = { from: "默认 60。", to: `默认 60，本预设为 ${INPUTS.Timeout}。` };
const HOSTS = ["prod-yabuli.qianwen.com", "oauth2-open.qianwen.com", "yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com"];
/** Google API 密钥的样子；拆开写，免得本文件自己被扫描工具当成带密钥 */
const GOOGLE_KEY = new RegExp("AI" + "za[0-9A-Za-z_-]{35}");

const count = (text, pattern) => text.match(new RegExp(pattern.source, `${pattern.flags}g`))?.length ?? 0;

/** 把 pattern 替换恰好一处；匹配到 0 处或多处都报错 */
function replaceOnce(text, pattern, replacer, what) {
	const found = count(text, pattern);
	if (found !== 1) throw new Error(`${what}：应恰好匹配 1 处，实际 ${found} 处`);
	return text.replace(pattern, replacer);
}

/** 切成「[title] 这一行及之前」「段内」「下一段及之后」三块；这一段必须恰好出现一次 */
function splitSection(text, title) {
	const heads = [...text.matchAll(/^\[[^\]\n]*\]$/gm)];
	const own = heads.filter(match => match[0] === title);
	if (own.length !== 1) throw new Error(`${title}：应恰好出现 1 次，实际 ${own.length} 次`);
	const start = own[0].index + title.length;
	const end = heads.find(match => match.index > own[0].index)?.index ?? text.length;
	return [text.slice(0, start), text.slice(start, end), text.slice(end)];
}

/** @param {string} source Siri.LLM.lpx 的内容 @returns {string} Gemini 预设的内容 */
export function makeGeminiPreset(source) {
	let [head, args, rest] = splitSection(source, "[Argument]");
	head = replaceOnce(head, /^#!name=.*$/m, () => `#!name=${NAME}`, "#!name");
	head = replaceOnce(head, /^#!desc=/m, () => `#!desc=${DESC_PREFIX}`, "#!desc");
	args = replaceOnce(args, /^(Provider = select,)("[^"\n]*"(?:,"[^"\n]*")*)(,tag=)/m, (_, start, list, end) => {
		const options = list.match(/"[^"\n]*"/g);
		const others = options.filter(option => option !== '"gemini"');
		if (options.length - others.length !== 1) throw new Error(`[Argument] Provider：选项里应恰好有 1 个 "gemini"，实际 ${options.length - others.length} 个`);
		return `${start}${['"gemini"', ...others].join(",")}${end}`;
	}, "[Argument] Provider");
	for (const [name, value] of Object.entries(INPUTS))
		args = replaceOnce(args, new RegExp(`^(${name} = input,)"[^"\\n]*"(,tag=)`, "m"), (_, start, end) => `${start}"${value}"${end}`, `[Argument] ${name}`);
	args = replaceOnce(args, new RegExp(`^(Timeout = input,[^\\n]*)${TIMEOUT_NOTE.from}$`, "m"), (_, start) => `${start}${TIMEOUT_NOTE.to}`, "[Argument] Timeout 的说明");
	return head + args + rest;
}

/** 自检：该改的都改对了，别的行一行没动，主机名和脚本网址都在，没有密钥。不对就抛错 */
export function checkGeminiPreset(source, preset) {
	const fail = message => {
		throw new Error(`自检失败：${message}`);
	};
	const before = source.split("\n");
	const after = preset.split("\n");
	const expectOne = (test, what) => {
		const found = after.filter(test).length;
		if (found !== 1) fail(`${what} 应恰好出现 1 次，实际 ${found} 次`);
	};
	expectOne(line => line === `#!name=${NAME}`, `#!name=${NAME}`);
	expectOne(line => line.startsWith(`#!desc=${DESC_PREFIX}`), `#!desc=${DESC_PREFIX}…`);
	expectOne(line => line.startsWith('Provider = select,"gemini",'), 'Provider = select,"gemini",…');
	for (const [name, value] of Object.entries(INPUTS)) expectOne(line => line.startsWith(`${name} = input,"${value}",tag=`), `${name} = input,"${value}"`);
	expectOne(line => line.startsWith("Timeout = input,") && line.endsWith(TIMEOUT_NOTE.to), `Timeout 的说明以「${TIMEOUT_NOTE.to}」结尾`);

	const changeable = ["#!name=", "#!desc=", "Provider = ", ...Object.keys(INPUTS).map(name => `${name} = `)];
	if (before.length !== after.length) fail(`行数变了：${before.length} → ${after.length}`);
	before.forEach((line, index) => {
		if (line !== after[index] && !changeable.some(prefix => line.startsWith(prefix) && after[index].startsWith(prefix))) fail(`第 ${index + 1} 行不该被改动`);
	});

	const [, mitm] = splitSection(preset, "[MitM]");
	const hostLines = mitm.match(/^hostname = .*$/gm) ?? [];
	if (hostLines.length !== 1) fail(`[MitM] 里应恰好有 1 行 hostname，实际 ${hostLines.length} 行`);
	const hosts = hostLines[0].slice("hostname = ".length).split(/\s*,\s*/);
	for (const host of HOSTS) if (!hosts.includes(host)) fail(`[MitM] hostname 缺少 ${host}`);

	if (count(preset, /\bscript-path=https:\/\/raw\.githubusercontent\.com\//m) < 1) fail("没有以 https://raw.githubusercontent.com/ 开头的 script-path");
	if (GOOGLE_KEY.test(preset)) fail("预设里出现了疑似 Google API 密钥");
	if (GOOGLE_KEY.test(readFileSync(new URL(import.meta.url), "utf8"))) fail("脚本里出现了疑似 Google API 密钥");
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
	try {
		const source = readFileSync(SOURCE, "utf8");
		writeFileSync(TARGET, makeGeminiPreset(source));
		checkGeminiPreset(source, readFileSync(TARGET, "utf8"));
		console.log(`已生成 ${fileURLToPath(TARGET)}：Provider=gemini，GeminiModel=${CHAT_MODEL}，ImageProvider=gemini，ImageModel=${IMAGE_MODEL}，Timeout=90，ReasoningEffort=${INPUTS.ReasoningEffort}，GeminiKey 留空`);
	} catch (error) {
		console.error(`make-gemini-preset：${error.message}`);
		process.exit(1);
	}
}
