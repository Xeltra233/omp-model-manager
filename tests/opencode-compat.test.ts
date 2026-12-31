import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { closeLocalProxyServer } from "../local-proxy-service.ts";
import { syncProviderToModelsConfigDoc } from "../models-config-sync.ts";
import { getClientHeadersForProfile } from "../presets/client-headers.ts";
import { reconcileProvider, unregisterManagedProvider } from "../provider-registrar.ts";
import { createProviderDraftFromStored, upsertProviderInDocument } from "../state-document.ts";
import { parseStateFile, serializeMetadataState } from "../state-metadata-store.ts";
import { buildStateDocumentFromModelsJson } from "../state-store.ts";
import type { StateDocument, StoredProvider } from "../types.ts";

const provider: StoredProvider = {
	name: "Gateway", managed: true, api: "openai-responses", baseUrl: "https://gateway.test/v1",
	clientHeaderProfile: "opencode", models: [{ id: "demo", input: ["text"], reasoning: false,
		contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		headers: { "x-native": "keep" }, preferWebsockets: false }],
};
const cli = { "user-agent": "opencode/latest/2.6.6/cli", "x-opencode-client": "cli" };

test("OpenCode: 四协议的模板不重放抓包中的动态字段，自动推荐不变", () => {
	for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const) {
		const captures = { opencode: { capturedAt: "2026-12-31", headers: { "X-OpenCode-Session": "old", "X-Session-Id": "old", "x-extra": "old" } } };
		assert.deepEqual(getClientHeadersForProfile("opencode", api, {}, captures), cli);
		assert.notEqual(getClientHeadersForProfile("recommended", api, {})?.["x-opencode-client"], "cli");
	}
});

test("Codex → OpenCode → 不添加：重读后不残留会话头，保留原生字段和同名自定义项", async () => {
	const codex = { ...provider, clientHeaderProfile: "codex-cli" as const };
	let doc = syncProviderToModelsConfigDoc({ providers: {} }, "gateway", codex, {}, {});
	let state: StateDocument = { version: 2, providers: { gateway: codex }, managedProviderIds: ["gateway"],
		requestHeaderProfiles: { opencode: { name: "Local", headers: { "x-local": "keep" } } }, clientHeaderCaptures: {} };
	for (const profile of ["opencode", "disabled"] as const) {
		state = await buildStateDocumentFromModelsJson(doc, parseStateFile(serializeMetadataState(state)).metadata);
		const draft = createProviderDraftFromStored("gateway", state.providers.gateway!);
		draft.clientHeaderProfile = profile;
		state = upsertProviderInDocument(state, "gateway", draft);
		doc = syncProviderToModelsConfigDoc(doc, "gateway", state.providers.gateway!, {}, {});
		const model = doc.providers.gateway!.models![0]!;
		assert.deepEqual(model.headers, { "x-native": "keep", ...(profile === "opencode" ? cli : {}) });
		assert.equal(model.compat?.promptCacheSessionHeader, undefined);
		const metadata = parseStateFile(serializeMetadataState(state)).metadata;
		assert.equal(metadata.providers.gateway?.clientHeaderProfile, profile);
		assert.equal(metadata.requestHeaderProfiles.opencode?.headers["x-local"], "keep");
	}
});

function context(id: string, parentSession?: string, forkTrigger?: string, cwd = "/private/project"): ExtensionContext {
	return { cwd, sessionManager: { getSessionId: () => id, getHeader: () => ({ parentSession, forkTrigger }) } } as unknown as ExtensionContext;
}

type Registration = Parameters<ExtensionAPI["registerProvider"]>[1];
async function runtime(ctx: ExtensionContext, source = provider) {
	let registered!: Registration;
	const pi = { registerProvider(_id: string, config: Registration) { registered = config; }, unregisterProvider() {} } as unknown as ExtensionAPI;
	await reconcileProvider(pi, "gateway", source, {}, {}, ctx);
	const model = registered.models![0]!;
	return { headers: { ...registered.headers, ...model.headers }, baseUrl: model.baseUrl ?? registered.baseUrl, compat: model.compat, pi };
}

test("OpenCode: 续接保持标识，独立会话隔离，子会话与分支只共享来源的缓存路由", async () => {
	const id = "01a24f44-7c76-7052-b3eb-93f694e96b05";
	const { headers: root, pi } = await runtime(context(id));
	try {
		const sid = root["x-opencode-session-id"]!;
		assert.match(sid, /^ses_[0-9a-f]{12}[a-zA-Z0-9]{14}$/);
		assert.match(root["x-opencode-project"]!, /^[0-9a-f]{40}$/);
		assert.equal(root["x-opencode-parent-session-id"], undefined);
		assert.deepEqual((await runtime(context(id))).headers, root);
		const next = (await runtime(context("next"))).headers;
		assert.notEqual(next["x-opencode-session-id"], sid);
		assert.equal(next["x-opencode-project"], root["x-opencode-project"]);
		assert.notEqual((await runtime(context("other", undefined, undefined, "/other"))).headers["x-opencode-project"], root["x-opencode-project"]);
		const task = (await runtime(context("task", id, "task"))).headers;
		const fork = (await runtime(context("fork", `/private/date_${id}.jsonl`, "fork"))).headers;
		for (const headers of [root, task, fork]) {
			assert.equal(headers["x-session-id"], sid);
			assert.equal(headers["x-session-affinity"], sid);
			assert.equal(headers["x-opencode-session"], sid);
			assert.ok(!JSON.stringify(headers).includes(id) && !JSON.stringify(headers).includes("/private"));
		}
		assert.notEqual(task["x-opencode-session-id"], sid);
		assert.notEqual(fork["x-opencode-session-id"], sid);
		for (const key of ["x-parent-session-id", "x-opencode-parent-session-id"]) {
			assert.equal(task[key], sid);
			assert.equal(fork[key], undefined);
		}
	} finally { unregisterManagedProvider(pi, "gateway"); }
});

test("OpenCode: 仅在 Messages 运行期允许网关接收模板 UA，保留显式禁用", async () => {
	const mixed = { ...provider, models: [{ ...provider.models[0]!, api: "anthropic-messages" }] };
	const live = await runtime(context("one"), mixed);
	try {
		assert.deepEqual(live.compat, { allowAnthropicHeaderOverrides: true });
		const native = syncProviderToModelsConfigDoc({ providers: {} }, "gateway", mixed, {}, {});
		assert.equal(native.providers.gateway!.models![0]!.compat?.allowAnthropicHeaderOverrides, undefined);
		const disabled = await runtime(context("one"), { ...mixed, compat: { allowAnthropicHeaderOverrides: false } });
		assert.deepEqual(disabled.compat, { allowAnthropicHeaderOverrides: false });
		assert.equal((await runtime(context("one"))).compat, undefined);
	} finally { unregisterManagedProvider(live.pi, "gateway"); }
});

test("OpenCode: Responses 握手被拒后 HTTP 回退沿用同一组头", { timeout: 5000 }, async () => {
	const seen: Headers[] = [];
	const server = createServer((req, res) => { seen.push(new Headers(req.headers as Record<string, string>)); res.end("ok"); });
	server.on("upgrade", (req, socket) => {
		seen.push(new Headers(req.headers as Record<string, string>));
		socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const addr = server.address();
		assert.ok(addr && typeof addr !== "string");
		const live = await runtime(context("first"), { ...provider, baseUrl: `http://127.0.0.1:${addr.port}/v1`,
			models: [{ ...provider.models[0]!, preferWebsockets: true }] });
		const response = await fetch(`${live.baseUrl}/responses`, { method: "POST", headers: live.headers,
			body: JSON.stringify({ stream: true, model: "demo", input: "one" }) });
		assert.equal(await response.text(), "ok");
		assert.equal(seen.length, 2);
		for (const h of seen) {
			assert.equal(h.get("user-agent"), cli["user-agent"]);
			assert.equal(h.get("x-opencode-client"), "cli");
			assert.ok(h.get("x-opencode-session-id"));
			assert.equal(h.get("x-opencode-session"), seen[0]!.get("x-opencode-session-id"));
		}
		unregisterManagedProvider(live.pi, "gateway");
	} finally {
		await closeLocalProxyServer();
		server.close();
		await once(server, "close");
	}
});
