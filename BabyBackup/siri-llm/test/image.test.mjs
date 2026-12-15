import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import { IMAGE_HOST, IMAGE_PATH } from "../src/constants.mjs";
import { MAX_IMAGE_BYTES, buildGeminiImageRequest, buildImageRequest, generateImage, inspectImage, parseGeminiImageResponse, parseImageResponse, publishImage, usesGeminiNative } from "../src/image.mjs";
import { loadImage } from "../src/state.mjs";
import { fakeJpeg, fakePng, startFakeProvider } from "./helpers.mjs";

const imageCfg = (baseURL, extra = {}) => ({ ok: true, provider: "relay", label: "中转", baseURL, key: "k-img", model: "img-1", extra });
const storedKeys = () => [...surge.store.keys()].filter(key => key.startsWith("SiriLLMImage_"));

test("buildImageRequest：地址、认证头、请求体（附带各家要求的额外参数）；没有密钥时不发认证头", () => {
	const req = buildImageRequest({ baseURL: "https://api.openai.com/v1/", key: "sk-1", model: "gpt-image-1", extra: { output_format: "jpeg" } }, "a baby penguin");
	assert.equal(req.url, "https://api.openai.com/v1/images/generations");
	assert.equal(req.headers.Authorization, "Bearer sk-1");
	assert.deepEqual(JSON.parse(req.body), { model: "gpt-image-1", prompt: "a baby penguin", output_format: "jpeg" });
	assert.ok(!("Authorization" in buildImageRequest({ baseURL: "https://a.com/v1", key: "", model: "m", extra: {} }, "p").headers));
});

test("parseImageResponse：base64、网址、硅基流动的 images[]、另一种 b64 字段", () => {
	assert.deepEqual(parseImageResponse(200, JSON.stringify({ data: [{ b64_json: "QUJD" }] })), { b64: "QUJD" });
	assert.deepEqual(parseImageResponse(200, JSON.stringify({ data: [{ url: "https://x.test/a.png", revised_prompt: "p" }] })), { url: "https://x.test/a.png" });
	assert.deepEqual(parseImageResponse(200, JSON.stringify({ images: [{ url: "https://x.test/b.png" }] })), { url: "https://x.test/b.png" });
	assert.deepEqual(parseImageResponse(200, JSON.stringify({ data: [{ b64: "QUJD" }] })), { b64: "QUJD" });
});

test("parseImageResponse：各种出错情形都给出中文原因", () => {
	assert.throws(() => parseImageResponse(401, JSON.stringify({ error: { message: "invalid key" } })), /上游返回 401：invalid key/);
	assert.throws(() => parseImageResponse(200, JSON.stringify({ error: { message: "内容被拦截" } })), /上游报错：内容被拦截/);
	assert.throws(() => parseImageResponse(200, JSON.stringify({ data: [] })), /上游没有返回图片/);
	assert.throws(() => parseImageResponse(200, JSON.stringify({ data: [{ b64_json: "" }] })), /上游没有返回图片/);
	assert.throws(() => parseImageResponse(200, "<html>"), /上游返回的不是 JSON/);
	assert.throws(() => parseImageResponse(200, "", "application/octet-stream"), /上游返回 200，但内容是空的（Content-Type: application\/octet-stream）/);
	assert.throws(() => parseImageResponse(204, ""), /上游返回 204，但内容是空的。/);
});

test("generateImage：上游返回 200 但内容是空的（被防护拦了），报错里带状态码和 Content-Type", async t => {
	const up = await startFakeProvider({ image: () => ({ bytes: new Uint8Array(0), type: "application/octet-stream" }) });
	t.after(() => up.close());
	surge.reset();
	await assert.rejects(generateImage(imageCfg(`${up.url}/v1`), "p", { timeout: 5 }), /上游返回 200，但内容是空的（Content-Type: application\/octet-stream）。可能是这个入口没开放这个接口/);
});

test("generateImage：上游直接给 base64", async t => {
	const png = fakePng(640, 480, 50);
	const up = await startFakeProvider({ image: () => ({ body: { data: [{ b64_json: bytesToBase64(png) }] } }) });
	t.after(() => up.close());
	surge.reset();
	const bytes = await generateImage(imageCfg(`${up.url}/v1`, { b: 1 }), "a penguin", { timeout: 5, policy: "代理组" });
	assert.deepEqual([...bytes], [...png]);
	assert.equal(up.requests[0].url, "/v1/images/generations");
	assert.deepEqual(up.requests[0].body, { model: "img-1", prompt: "a penguin", b: 1 });
	assert.equal(surge.calls[0].policy, "代理组");
});

test("generateImage：上游给的是网址，就再下载一次（二进制模式）", async t => {
	const jpeg = fakeJpeg(512, 512);
	const holder = {};
	const up = await startFakeProvider({
		image: () => ({ body: { data: [{ url: `${holder.url}/files/a.jpg` }] } }),
		file: () => ({ bytes: jpeg, type: "image/jpeg" }),
	});
	holder.url = up.url;
	t.after(() => up.close());
	surge.reset();
	const bytes = await generateImage(imageCfg(`${up.url}/v1`), "p", { timeout: 5 });
	assert.deepEqual([...bytes], [...jpeg]);
	const download = surge.calls.at(-1);
	assert.deepEqual([download.method, download["binary-mode"], download.headers.Accept], ["GET", true, "image/*"]);
});

test("generateImage：下载失败、上游报错、连不上、返回空图片都抛出中文信息", async t => {
	const holder = {};
	const up = await startFakeProvider({ image: () => ({ body: { data: [{ url: `${holder.url}/files/missing.png` }] } }), file: () => ({ status: 404, body: {} }) });
	holder.url = up.url;
	const bad = await startFakeProvider({ image: () => ({ status: 401, body: { error: { message: "密钥无效" } } }) });
	const empty = await startFakeProvider({ image: () => ({ body: { data: [{ b64_json: "=" }] } }) });
	t.after(() => Promise.all([up.close(), bad.close(), empty.close()]));
	surge.reset();
	await assert.rejects(generateImage(imageCfg(`${up.url}/v1`), "p", { timeout: 5 }), /下载图片失败：HTTP 404/);
	await assert.rejects(generateImage(imageCfg(`${bad.url}/v1`), "p", { timeout: 5 }), /上游返回 401：密钥无效/);
	await assert.rejects(generateImage(imageCfg(`${empty.url}/v1`), "p", { timeout: 5 }), /返回的图片是空的/);
	await assert.rejects(generateImage(imageCfg("http://127.0.0.1:1/v1"), "p", { timeout: 5 }), /连不上画图服务/);
});

const geminiCfg = (baseURL, model = "gemini-nano-banana-3") => ({ ok: true, provider: "gemini", label: "Gemini", baseURL, key: "k-gem", model, extra: {} });

test("Gemini 画图：非 imagen 模型走原生 generateContent（地址去掉 /openai，用 x-goog-api-key），imagen 仍走 /images/generations", () => {
	const base = "https://generativelanguage.googleapis.com/v1beta/openai";
	assert.equal(usesGeminiNative(geminiCfg(base)), true);
	assert.equal(usesGeminiNative(geminiCfg(base, "gemini-3-pro-image")), true);
	assert.equal(usesGeminiNative(geminiCfg(base, "imagen-3.0-generate-002")), false);
	assert.equal(usesGeminiNative(geminiCfg(base, "models/imagen-4.0-generate-001")), false);
	assert.equal(usesGeminiNative({ ...geminiCfg(base), provider: "openai" }), false, "别家不受影响");

	const req = buildImageRequest(geminiCfg(base + "/"), "a baby penguin");
	assert.equal(req.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent");
	assert.equal(req.headers["x-goog-api-key"], "k-gem");
	assert.ok(!("Authorization" in req.headers));
	assert.deepEqual(JSON.parse(req.body), { contents: [{ parts: [{ text: "a baby penguin" }] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"] } });
	assert.equal(buildGeminiImageRequest(geminiCfg(base, "models/gemini-2.5-flash-image"), "x").url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
	assert.ok(!("x-goog-api-key" in buildGeminiImageRequest({ ...geminiCfg(base), key: "" }, "x").headers));

	const old = buildImageRequest({ ...geminiCfg(base, "imagen-3.0-generate-002"), extra: { response_format: "b64_json" } }, "p");
	assert.equal(old.url, base + "/images/generations");
	assert.equal(old.headers.Authorization, "Bearer k-gem");
});

test("parseGeminiImageResponse：取 inlineData 的 base64（跳过文字块）；各种出错情形都给出中文原因", () => {
	const ok = { candidates: [{ content: { parts: [{ text: "好的" }, { inlineData: { mimeType: "image/jpeg", data: "QUJD" } }] } }] };
	assert.deepEqual(parseGeminiImageResponse(200, JSON.stringify(ok)), { b64: "QUJD" });
	assert.deepEqual(parseGeminiImageResponse(200, JSON.stringify({ candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: "QUJD" } }] } }] })), { b64: "QUJD" });
	assert.throws(() => parseGeminiImageResponse(404, JSON.stringify({ error: { message: "model not found" } })), /上游返回 404：model not found/);
	assert.throws(() => parseGeminiImageResponse(200, JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } })), /提示词被拦截（SAFETY）/);
	assert.throws(() => parseGeminiImageResponse(200, JSON.stringify({ candidates: [{ finishReason: "IMAGE_SAFETY" }] })), /上游没有返回图片（IMAGE_SAFETY）/);
	assert.throws(() => parseGeminiImageResponse(200, JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "我只能用文字回答" }] } }] })), /上游没有返回图片。模型说：我只能用文字回答/);
	assert.throws(() => parseGeminiImageResponse(200, JSON.stringify({ candidates: [] })), /上游没有返回图片/);
	assert.throws(() => parseGeminiImageResponse(200, "<html>"), /上游返回的不是 JSON/);
});

test("generateImage：Gemini 非 imagen 模型，请求发到 generateContent，返回的 inlineData 变成图片字节", async t => {
	const jpeg = fakeJpeg(640, 480);
	const up = await startFakeProvider({ other: () => ({ body: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: bytesToBase64(jpeg) } }] } }] } }) });
	t.after(() => up.close());
	surge.reset();
	const bytes = await generateImage(geminiCfg(`${up.url}/v1beta/openai`), "a penguin", { timeout: 5, policy: "代理组" });
	assert.deepEqual([...bytes], [...jpeg]);
	assert.equal(up.requests[0].url, "/v1beta/models/gemini-nano-banana-3:generateContent");
	assert.equal(up.requests[0].body.contents[0].parts[0].text, "a penguin");
	assert.equal(surge.calls[0].policy, "代理组");
	const bad = await startFakeProvider({ other: () => ({ status: 400, body: { error: { message: "API key not valid" } } }) });
	t.after(() => bad.close());
	await assert.rejects(generateImage(geminiCfg(`${bad.url}/v1beta/openai`), "p", { timeout: 5 }), /上游返回 400：API key not valid/);
});

test("publishImage：存进本地存储，地址在千问图片的主机名下，尺寸来自图片本身", () => {
	surge.reset();
	const png = publishImage(fakePng(800, 600));
	assert.match(png.url, new RegExp(`^https://${IMAGE_HOST.replaceAll(".", "\\.")}${IMAGE_PATH}[0-9a-f]{32}\\.png$`));
	assert.deepEqual([png.width, png.height], [800, 600]);
	const id = /([0-9a-f]{32})\.png$/.exec(png.url)[1];
	const saved = JSON.parse(surge.store.get(`SiriLLMImage_${id}`));
	assert.equal(saved.mime, "image/png");
	assert.equal(saved.b64, bytesToBase64(fakePng(800, 600)));

	const jpg = publishImage(fakeJpeg(300, 200));
	assert.match(jpg.url, /\.jpg$/);
	assert.deepEqual([jpg.width, jpg.height], [300, 200]);
});

test("publishImage：认不出的格式、太大的图片都会拒绝，且不留下数据", () => {
	surge.reset();
	assert.throws(() => publishImage(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), /格式不支持/);
	assert.throws(() => publishImage(new Uint8Array(MAX_IMAGE_BYTES + 1)), /图片太大（9\.1 MB），超过了本地能存的 9\.0 MB/);
	assert.deepEqual(storedKeys(), []);
});

test("publishImage：只保留最新的 5 张，旧的被删掉", () => {
	surge.reset();
	const ids = Array.from({ length: 7 }, (_, i) => /([0-9a-f]{32})\.png$/.exec(publishImage(fakePng(100 + i, 100)).url)[1]);
	assert.equal(storedKeys().length, 5);
	assert.deepEqual(storedKeys().sort(), ids.slice(2).map(id => `SiriLLMImage_${id}`).sort());
	assert.deepEqual(JSON.parse(surge.store.get("SiriLLM")).images, ids.slice(2).map(id => ({ id, n: 1 })));
});

test("publishImage：超过一块的大图分块存，上限那么大的图也存得下，取回来一字节不差", () => {
	surge.reset();
	const big = fakePng(4000, 3000, 3_000_000);
	const id = /([0-9a-f]{32})\.png$/.exec(publishImage(big).url)[1];
	assert.deepEqual(storedKeys().sort(), [`SiriLLMImage_${id}`, `SiriLLMImage_${id}_1`], "3 MB 的图以前会被拒绝");
	assert.equal(loadImage(id).b64, bytesToBase64(big));

	surge.reset();
	const max = fakePng(8000, 8000, MAX_IMAGE_BYTES - 33);
	assert.equal(max.length, MAX_IMAGE_BYTES);
	const maxId = /([0-9a-f]{32})\.png$/.exec(publishImage(max).url)[1];
	assert.equal(storedKeys().length, 4);
	assert.equal(loadImage(maxId).b64, bytesToBase64(max));
});

test("设置面板里写的图片大小上限，和代码里的一致", () => {
	assert.ok(readFileSync(new URL("../src/web-client.mjs", import.meta.url), "utf8").includes(`图片要小于 ${MAX_IMAGE_BYTES / 1e6} MB`));
});

test("inspectImage：给出格式和尺寸；太大、认不出格式时抛出和发布图片时一样的说明，而且不存任何东西", () => {
	surge.reset();
	assert.deepEqual(inspectImage(fakePng(640, 480)), { mime: "image/png", ext: "png", width: 640, height: 480, known: true });
	assert.deepEqual(inspectImage(fakeJpeg(800, 600)), { mime: "image/jpeg", ext: "jpg", width: 800, height: 600, known: true });
	assert.throws(() => inspectImage(fakePng(8, 8, MAX_IMAGE_BYTES)), /图片太大（9\.1 MB），超过了本地能存的 9\.0 MB/);
	assert.throws(() => inspectImage(Uint8Array.from([1, 2, 3])), /图片格式不支持/);
	assert.equal(storedKeys().length, 0);
	assert.equal(surge.store.has("SiriLLM"), false);
});
