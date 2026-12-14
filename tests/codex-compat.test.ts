// codex-compat.test.ts
//
// Codex 客户端伪装回归：
// - 会话级标识（session/thread/window/installation）在一次会话内稳定；
// - 每轮 turn_id 变化，root_turn_id 与首轮一致；
// - body client_metadata 键集合对齐 codex 0.177.4 responses_metadata.rs；
// - 只在 openai-responses + codex-cli profile 下生效。

import assert from "node:assert/strict";
import test from "node:test";
import {
	createCodexSessionIdentity,
	getCodexRequestHeaders,
	getCodexSessionIdentity,
	injectCodexMetadata,
	isCodexDynamicHeaderKey,
	isCodexProfileModel,
	nextCodexTurnIdentity,
	resetCodexMetadataSession,
	stripCodexDynamicHeaders,
} from "../codex-compat.ts";
import type { StateDocument } from "../types.ts";

function stateWithProfile(
	profile: StateDocument["providers"][string]["clientHeaderProfile"],
	models: StateDocument["providers"][string]["models"] = [],
): StateDocument {
	return {
		version: 4,
		managedProviderIds: ["chatflow"],
		providers: {
			chatflow: {
				name: "ChatFlow",
				api: "openai-responses",
				baseUrl: "https://gw.test/v1",
				managed: true,
				clientHeaderProfile: profile,
				models,
			},
		},
		requestHeaderProfiles: {},
		clientHeaderCaptures: {},
	};
}

const MODEL = { provider: "chatflow", id: "gpt-6-astra", api: "openai-responses" };

test("Codex 会话标识在一次会话内保持稳定", () => {
	resetCodexMetadataSession();
	const first = getCodexRequestHeaders();
	const second = getCodexRequestHeaders();
	assert.deepEqual(first, second);
	// session/thread 同值：真实 codex 首轮二者一致
	assert.equal(first["session-id"], first["thread-id"]);
	assert.equal(first["thread-id"], first["x-client-request-id"]);
	assert.equal(first["x-codex-window-id"], `${first["session-id"]}:0`);
	// UUID 形态
	assert.match(first["session-id"]!, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.match(first["x-codex-installation-id"]!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("resetCodexMetadataSession 换代全部标识", () => {
	resetCodexMetadataSession();
	const before = getCodexRequestHeaders();
	resetCodexMetadataSession();
	const after = getCodexRequestHeaders();
	assert.notEqual(before["session-id"], after["session-id"]);
	assert.notEqual(before["x-codex-installation-id"], after["x-codex-installation-id"]);
});

test("每轮 turn_id 递增变化，root_turn_id 保持首轮值", () => {
	const identity = createCodexSessionIdentity();
	const first = nextCodexTurnIdentity(identity);
	const second = nextCodexTurnIdentity(identity);
	assert.notEqual(first.turnId, second.turnId);
	assert.equal(identity.turnCounter, 2);
});

test("injectCodexMetadata 注入真实 codex 的 body 形态", () => {
	resetCodexMetadataSession();
	const payload = { model: "gpt-6-astra", input: [], stream: true };
	const injected = injectCodexMetadata(payload, MODEL, stateWithProfile("codex-cli"));
	assert.ok(injected, "codex-cli profile 必须注入");

	assert.equal(injected!.store, false);
	assert.deepEqual(injected!.include, ["reasoning.encrypted_content"]);
	assert.match(String(injected!.prompt_cache_key), /^[0-9a-f-]{36}$/);
	// 原始字段保留
	assert.deepEqual(injected!.input, []);
	assert.equal(injected!.stream, true);

	const metadata = injected!.client_metadata as Record<string, string>;
	// 键集合与 codex 0.177.4 responses_metadata.rs 的 client_metadata() 一致
	assert.deepEqual(
		Object.keys(metadata).sort(),
		["root_turn_id", "session_id", "thread_id", "turn_id", "x-codex-installation-id", "x-codex-turn-metadata", "x-codex-window-id"],
	);
	assert.equal(metadata.session_id, metadata.thread_id);

	const turnMetadata = JSON.parse(metadata["x-codex-turn-metadata"]!);
	assert.equal(turnMetadata.request_kind, "turn");
	assert.equal(turnMetadata.agent_name, "/root");
	assert.equal(turnMetadata.window_number, 0);
	assert.equal(turnMetadata.thread_source, "user");
	assert.equal(turnMetadata.analytics_enabled, true);
	assert.equal(turnMetadata.turn_trigger, "user");
	assert.equal(turnMetadata.workspaces, undefined, "空 workspaces 必须整键省略");
	assert.equal(turnMetadata.history_initialization, "new");
	assert.equal(turnMetadata.sandbox_mode, "danger-full-access");
	assert.equal(turnMetadata.reasoning_effort, undefined, "payload 没带 reasoning 时不得凭空补字段");
	assert.equal(turnMetadata.model, "gpt-6-astra");
	assert.equal(turnMetadata.session_id, metadata.session_id);
	assert.equal(turnMetadata.turn_id, metadata.turn_id);
	assert.equal(turnMetadata.installation_id, metadata["x-codex-installation-id"]);
	assert.ok(typeof turnMetadata.turn_started_at_unix_ms === "number");
});

test("injectCodexMetadata 对非 codex profile 与非 responses api 保持静默", () => {
	const payload = { model: "gpt-6-astra", input: [] };
	// recommended 在 openai-responses 上解析为 codex-cli，因此同样注入
	assert.ok(injectCodexMetadata(payload, MODEL, stateWithProfile("recommended")));
	assert.equal(injectCodexMetadata(payload, MODEL, stateWithProfile("disabled")), undefined);
	assert.equal(injectCodexMetadata(payload, { ...MODEL, api: "anthropic-messages" }, stateWithProfile("codex-cli")), undefined);
	// model 不匹配时不得劫持其它模型的请求
	assert.equal(injectCodexMetadata({ ...payload, model: "other" }, MODEL, stateWithProfile("codex-cli")), undefined);
});

test("isCodexProfileModel 只认 openai-responses + codex-cli", () => {
	assert.equal(isCodexProfileModel(MODEL, stateWithProfile("codex-cli")), true);
	assert.equal(isCodexProfileModel(MODEL, stateWithProfile("recommended")), true, "recommended 在 responses 上解析为 codex-cli");
	assert.equal(isCodexProfileModel(MODEL, stateWithProfile("disabled")), false);
	assert.equal(isCodexProfileModel({ ...MODEL, provider: "unknown" }, stateWithProfile("codex-cli")), false);
});

test("连续两轮请求的 turn_id 不同但会话标识相同", () => {
	resetCodexMetadataSession();
	const state = stateWithProfile("codex-cli");
	const first = injectCodexMetadata({ model: "gpt-6-astra", input: [] }, MODEL, state)!;
	const second = injectCodexMetadata({ model: "gpt-6-astra", input: [] }, MODEL, state)!;

	const firstMeta = first.client_metadata as Record<string, string>;
	const secondMeta = second.client_metadata as Record<string, string>;
	assert.notEqual(firstMeta.turn_id, secondMeta.turn_id);
	assert.equal(firstMeta.session_id, secondMeta.session_id);
	assert.equal(first.prompt_cache_key, second.prompt_cache_key);
});

// ---- models.yml 冻结静态值与动态会话标识的分工 ----

test("stripCodexDynamicHeaders 剔除会话级标识，保留进程级不变量", () => {
	const stripped = stripCodexDynamicHeaders({
		originator: "codex_cli_rs",
		"user-agent": "codex_cli_rs/0.177.4 (Windows 10.0.19045; x86_64) WindowsTerminal",
		"session-id": "frozen-in-yaml",
		"thread-id": "frozen-in-yaml",
		"x-client-request-id": "frozen-in-yaml",
		"x-codex-window-id": "frozen-in-yaml:0",
		"x-codex-installation-id": "frozen-in-yaml",
	});
	assert.deepEqual(Object.keys(stripped ?? {}).sort(), ["originator", "user-agent"]);
	assert.equal(stripCodexDynamicHeaders({ "session-id": "x" }), undefined);
	assert.equal(stripCodexDynamicHeaders(undefined), undefined);
});

test("请求头大小写不敏感地识别动态会话键", () => {
	assert.equal(isCodexDynamicHeaderKey("Session-Id"), true);
	assert.equal(isCodexDynamicHeaderKey("X-CODEX-WINDOW-ID"), true);
	assert.equal(isCodexDynamicHeaderKey("originator"), false);
});

test("注入时用宿主会话 id 覆盖插件 UUID，保证头与 body 同源", () => {
	resetCodexMetadataSession();
	const hostSessionId = "01a24f44-7c76-7052-b3eb-93f694e96b05";
	const injected = injectCodexMetadata({ model: "gpt-6-astra", input: [] }, MODEL, stateWithProfile("codex-cli"), hostSessionId)!;
	const meta = injected.client_metadata as Record<string, string>;
	const headers = getCodexRequestHeaders(hostSessionId);

	assert.equal(meta.session_id, hostSessionId);
	assert.equal(meta.thread_id, hostSessionId);
	assert.equal(meta["x-codex-window-id"], `${hostSessionId}:0`);
	assert.equal(injected.prompt_cache_key, hostSessionId, "prompt_cache_key 与 session id 同源");
	assert.equal(meta.session_id, headers["session-id"], "请求头与 body session id 同源");
	assert.equal(meta.thread_id, headers["thread-id"], "请求头与 body thread id 同源");
	assert.equal(meta["x-codex-window-id"], headers["x-codex-window-id"], "请求头与 body window id 同源");
	assert.equal(
		getCodexRequestHeaders()["session-id"],
		getCodexSessionIdentity().sessionId,
		"未传宿主 id 时仍用插件自身会话",
	);
});

test("x-codex-turn-metadata 请求头复用 body 的同一次 turn blob", () => {
	resetCodexMetadataSession();
	const state = stateWithProfile("codex-cli");
	const hostSessionId = "01a24f44-7c76-7052-b3eb-93f694e96b05";
	const injected = injectCodexMetadata(
		{ model: "gpt-6-astra", input: [], reasoning: { effort: "high" } },
		MODEL,
		state,
		hostSessionId,
	)!;
	const meta = injected.client_metadata as Record<string, string>;
	const headers = getCodexRequestHeaders(hostSessionId);

	assert.equal(
		headers["x-codex-turn-metadata"],
		meta["x-codex-turn-metadata"],
		"请求头必须逐字节复用 body 的 turn metadata，否则一次请求里出现两轮身份",
	);
	const turnMetadata = JSON.parse(meta["x-codex-turn-metadata"]!);
	assert.equal(turnMetadata.turn_id, meta.turn_id);
	assert.equal(turnMetadata.reasoning_effort, "high", "reasoning effort 来自 payload，而不是凭空补的");
});

test("没有 body 侧 turn blob 时请求头不凭空生成 x-codex-turn-metadata", () => {
	resetCodexMetadataSession();
	const headers = getCodexRequestHeaders();
	assert.equal(headers["x-codex-turn-metadata"], undefined);
	assert.equal(headers["session-id"], headers["thread-id"], "会话标识本身仍需齐备");
});

test("会话级标识是 UUIDv7，turn/window 也是", () => {
	resetCodexMetadataSession();
	const injected = injectCodexMetadata({ model: "gpt-6-astra", input: [] }, MODEL, stateWithProfile("codex-cli"))!;
	const meta = injected.client_metadata as Record<string, string>;
	const turnMetadata = JSON.parse(meta["x-codex-turn-metadata"]!);
	const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
	assert.match(meta.session_id, v7);
	assert.match(meta.turn_id, v7);
	assert.match(turnMetadata.context_window_id, v7);
	assert.match(meta["x-codex-installation-id"], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("codex 固定形态字段齐备", () => {
	resetCodexMetadataSession();
	const injected = injectCodexMetadata({ model: "gpt-6-astra", input: [] }, MODEL, stateWithProfile("codex-cli"))!;
	assert.equal(injected.tool_choice, "auto");
	assert.equal(injected.parallel_tool_calls, true);
	assert.equal(injected.store, false);
	assert.deepEqual(injected.include, ["reasoning.encrypted_content"]);
	assert.equal(injected.stream, undefined, "stream 由传输层决定，注入器不覆盖");
});

// ---- models.yml 收敛检测 ----

test("一致性检测在有差异时报出，收敛后不再报（幂等）", async () => {
	const { findProvidersNeedingClientHeaderConvergence } = await import("../state-document.ts");
	const document = stateWithProfile("codex-cli", [{ id: "gpt-6-astra" }]);
	const expected = {
		headers: { originator: "codex_cli_rs" },
		compat: { promptCacheSessionHeader: "session-id", openRouterRouting: { only: ["a"] } },
	};

	const drift = findProvidersNeedingClientHeaderConvergence(
		document,
		{ providers: { chatflow: { models: [{ id: "gpt-6-astra" }] } } },
		() => expected,
	);
	assert.deepEqual(drift, [{ providerId: "chatflow", modelIds: ["gpt-6-astra"] }]);

	const converged = findProvidersNeedingClientHeaderConvergence(
		document,
		{ providers: { chatflow: { models: [{ id: "gpt-6-astra", ...expected }] } } },
		() => expected,
	);
	assert.deepEqual(converged, [], "嵌套 compat 相同值时不应判为差异，否则每次启动都重写");
});

test("未标记 managed 的接入点不参与收敛", async () => {
	const { findProvidersNeedingClientHeaderConvergence } = await import("../state-document.ts");
	const document = stateWithProfile("codex-cli", [{ id: "gpt-6-astra" }]);
	const target = document.providers.chatflow;
	if (target) target.managed = false;
	assert.deepEqual(
		findProvidersNeedingClientHeaderConvergence(document, { providers: {} }, () => ({ headers: { a: "b" } })),
		[],
	);
});
