import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { pickModelIdFromList } from "../tui/model-picker.ts";
import { editModel } from "../tui/editor-model.ts";
import type { ModelDraft } from "../types.ts";
import { Key } from "./terminal-keys.ts";

interface Rows {
	handleInput(data: string): void;
	render(width: number): string[];
	dispose?(): void;
}

function harness() {
	const components: Rows[] = [];
	const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
	const host = { requestRender() {}, size: () => ({ columns: 80, rows: 24 }) };
	const partialContext = {
		ui: {
			custom<T>(factory: (uiHost: typeof host, currentTheme: typeof theme, bindings: object, done: (value: T) => void) => Rows): Promise<T> {
				const { promise, resolve } = Promise.withResolvers<T>();
				const component = factory(host, theme, {}, (value) => {
					component.dispose?.();
					resolve(value);
				});
				components.push(component);
				return promise;
			},
			notify() { assert.fail("unexpected fetch warning"); },
			input() { assert.fail("unexpected manual fallback"); },
		},
	};
	// These component tests provide only the context methods reached by the UI under test.
	const ctx = partialContext as unknown as ExtensionCommandContext;
	return { ctx, components };
}

function draft(): ModelDraft {
	return {
		providerId: "fixture", providerName: "Fixture", api: "openai-completions",
		baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key", authHeader: true,
		clientHeaderProfile: "disabled", customClientHeaders: {}, httpProxyEnabled: false, httpProxyUrl: "",
		modelId: "", modelName: "", inputKinds: ["text"], reasoningMode: "disabled",
		contextWindow: 32000, maxTokens: 4096, selectedIndex: 0,
	};
}

async function nextComponent(components: Rows[], index: number): Promise<Rows> {
	// Fetch completion and the editor loop cross promise boundaries, never network time.
	for (let tick = 0; tick < 20 && !components[index]; tick++) await nextTick();
	assert.ok(components[index], `missing component ${index}`);
	return components[index]!;
}

test("视觉开启后可设图片上限；无效输入和取消保留原值，跟随 OMP 清除覆盖", async () => {
	const { ctx, components } = harness();
	const model = { ...draft(), modelId: "vision", imageCountBudget: 12 };
	const warnings: string[] = [];
	ctx.ui.notify = (message) => { warnings.push(message); };
	const inputs = ["12.5", "20abc", undefined, "30"];
	ctx.ui.input = async () => inputs.shift();
	const outcome = editModel(ctx, model, "编辑模型");
	let editor = components[0]!;
	assert.doesNotMatch(editor.render(80).join("\n"), /图片上限/);
	for (let i = 0; i < 3; i++) editor.handleInput(Key.down);
	editor.handleInput(Key.right);
	editor.handleInput(Key.down);
	for (const expected of [12, 12, 12, 30, undefined]) {
		editor.handleInput(Key.enter);
		const picker = await nextComponent(components, components.indexOf(editor) + 1);
		if (expected === undefined) picker.handleInput(Key.home);
		picker.handleInput(Key.enter);
		editor = await nextComponent(components, components.indexOf(picker) + 1);
		assert.equal(model.imageCountBudget, expected);
		assert.match(editor.render(80).join("\n"), new RegExp(`图片上限\\s+${expected ? `${expected} 张` : "跟随 OMP"}`));
	}
	assert.equal(warnings.length, 2);
	editor.handleInput(Key.ctrl("s"));
	assert.deepEqual(await outcome, { action: "save", draft: model });
});

test("模型选择器解码 CSI-u 搜索、忽略释放并返回选中模型", async () => {
	const { ctx, components } = harness();
	const outcome = pickModelIdFromList(ctx, "选择模型", ["alpha", "beta"], "");
	const picker = components[0]!;
	picker.handleInput("\x1b[98;1u");
	picker.handleInput("\x1b[98;1:3u");
	assert.match(picker.render(80).join("\n"), /搜索: b▌/);
	picker.handleInput(Key.enter);
	assert.equal(await outcome, "beta");
});

test("模型选择器支持中文搜索、退格和取消", async () => {
	const { ctx, components } = harness();
	const outcome = pickModelIdFromList(ctx, "选择模型", ["模型甲", "模型乙"], "");
	const picker = components[0]!;
	picker.handleInput("模型甲");
	assert.match(picker.render(80).join("\n"), /匹配 1 \/ 2/);
	picker.handleInput(Key.backspace);
	assert.match(picker.render(80).join("\n"), /搜索: 模型▌/);
	picker.handleInput(Key.escape);
	assert.equal(await outcome, undefined);
});

test("拉取进度可取消并中止请求，不跳入失败回退", async (t) => {
	let signal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", (_url: unknown, options: RequestInit) => {
		signal = options.signal!;
		const { promise, reject } = Promise.withResolvers<Response>();
		if (signal!.aborted) reject(signal!.reason);
		else signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
		return promise;
	});
	const { ctx, components } = harness();
	const model = draft();
	const outcome = editModel(ctx, model, "编辑模型");
	for (let tick = 0; tick < 20 && !signal; tick++) await nextTick();
	assert.ok(signal, "request must have started");
	assert.match(components[0]!.render(80).join("\n"), /Esc 返回/);
	components[0]!.handleInput(Key.escape);
	assert.equal(signal.aborted, true);
	const editor = await nextComponent(components, 1);
	assert.equal(model.modelId, "");
	editor.handleInput(Key.escape);
	assert.deepEqual(await outcome, { action: "cancel" });
});

test("拉取成功后可搜索选中模型并保存草稿", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }), { headers: { "content-type": "application/json" } }));
	const { ctx, components } = harness();
	const model = draft();
	const outcome = editModel(ctx, model, "编辑模型");
	const picker = await nextComponent(components, 1);
	picker.handleInput("beta");
	picker.handleInput(Key.enter);
	const editor = await nextComponent(components, 2);
	assert.equal(model.modelId, "beta");
	editor.handleInput(Key.ctrl("s"));
	assert.deepEqual(await outcome, { action: "save", draft: model });
});
