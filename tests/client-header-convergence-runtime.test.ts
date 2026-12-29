import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const agentDir = await mkdtemp(join(tmpdir(), "omp-model-manager-conv-runtime-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.OMP_CODING_AGENT_DIR = agentDir;

// 配置路径常量在模块导入时读取 PI_CODING_AGENT_DIR，必须先设置临时目录再加载。
const { default: modelManagerExtension } = await import("../index.ts");
const {
	MODELS_JSON_PATH,
	MODELS_YML_PATH,
	serializeModelsJson,
	serializeModelsYaml,
	readModelsConfigSnapshot,
} = await import("../models-config-manager.ts");
const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

beforeEach(async () => {
	await rm(agentDir, { recursive: true, force: true });
	await mkdir(STATE_DIR, { recursive: true });
});

after(async () => {
	await rm(agentDir, { recursive: true, force: true });
});

const staleCodexHeaders = {
	originator: "codex_cli_rs",
	"user-agent": "codex_cli_rs/0.172.0 (Windows 10.0.19045; x86_64) WindowsTerminal",
	"x-codex-beta-features": "remote_compaction_v2",
	"x-codex-exclude": "tools,usage.attribution",
	"x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
};

const modelsDocument = {
	providers: {
		gateway: {
			name: "Gateway",
			api: "openai-responses",
			baseUrl: "https://gw.test/v1",
			ompModelManager: { managed: true },
			piModelManager: { managed: true },
			models: [{
				id: "gpt-6-astra",
				reasoning: false,
				input: ["text"],
				contextWindow: 16000,
				maxTokens: 4000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				headers: staleCodexHeaders,
				compat: { promptCacheSessionHeader: "session-id" },
			}],
		},
	},
};

test("OMP resume 刷新旧 Codex 请求头和代理地址，不重选模型覆盖会话档位", async (t) => {
	await writeFile(MODELS_YML_PATH, serializeModelsYaml(modelsDocument), "utf8");
	await writeFile(MODELS_JSON_PATH, serializeModelsJson(modelsDocument), "utf8");
	await writeFile(STATE_PATH, `${JSON.stringify({
		version: 4,
		managedProviderIds: ["gateway"],
		providers: { gateway: { clientHeaderProfile: "recommended" } },
		models: {},
		requestHeaderProfiles: {},
		clientHeaderCaptures: {},
	}, null, 2)}\n`, "utf8");

	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
	const registered = new Map<string, { models?: Array<{ headers?: Record<string, string> }> }>();
	const selectedModels: unknown[] = [];
	const fakePi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		registerProvider(id: string, config: { models?: Array<{ headers?: Record<string, string> }> }) {
			registered.set(id, config);
		},
		unregisterProvider(id: string) {
			registered.delete(id);
		},
		setModel: async (model: unknown) => {
			selectedModels.push(model);
			return true;
		},
	} as unknown as ExtensionAPI;

	const activeModel = {
		provider: "gateway",
		id: "gpt-6-astra",
		api: "openai-responses",
		baseUrl: "https://gw.test/v1",
		headers: staleCodexHeaders,
		contextWindow: 16000,
	};
	const replacementModel = {
		provider: "gateway",
		id: "gpt-6-astra",
		api: activeModel.api,
		baseUrl: activeModel.baseUrl,
		contextWindow: 32000,
		compat: { promptCacheSessionHeader: "session-id" },
		resolveHeaders: async () => ({
			originator: "codex_cli_rs",
			"user-agent": "codex_cli_rs/0.177.4 (Windows 10.0.19045; x86_64) WindowsTerminal",
		}),
	};
	const notifications: string[] = [];
	const ctx = {
		model: activeModel,
		modelRegistry: {
			find: (provider: string, modelId: string) =>
				provider === "gateway" && modelId === "gpt-6-astra" ? replacementModel : undefined,
			refresh: async () => undefined,
		},
		ui: {
			notify: (message: string) => {
				notifications.push(message);
			},
		},
	} as unknown as ExtensionContext;

	await modelManagerExtension(fakePi);
	const sessionStart = handlers.get("session_start");
	assert.ok(sessionStart, "扩展必须注册 session_start 处理器");
	t.after(async () => handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx));
	// OMP 的冷启动和 --resume 发出相同的 session_start，不携带 reason。
	await sessionStart({ type: "session_start" }, ctx);

	assert.deepEqual(selectedModels, [], "同模型刷新不能向会话追加 default 档选模记录");
	assert.equal(ctx.model?.headers, undefined);
	assert.deepEqual(await ctx.model?.resolveHeaders?.(), await replacementModel.resolveHeaders());
	assert.deepEqual(ctx.model?.compat, replacementModel.compat);
	assert.equal(ctx.model?.contextWindow, 16000);
	const registeredHeader = registered.get("gateway")?.models?.[0]?.headers?.["user-agent"];
	assert.match(registeredHeader ?? "", /^codex_cli_rs\/0\.177\.4 /);
	const saved = (await readModelsConfigSnapshot()).document;
	const savedHeader = saved.providers.gateway?.models?.[0]?.headers?.["user-agent"];
	assert.match(savedHeader ?? "", /^codex_cli_rs\/0\.177\.4 /);

	// 请求头已经同步，再次恢复时只有本地代理地址变化。
	replacementModel.baseUrl = "http://127.0.0.1:23456/responses-route";
	await sessionStart({ type: "session_start" }, ctx);
	assert.equal(ctx.model?.baseUrl, replacementModel.baseUrl);
	assert.deepEqual(selectedModels, []);
	assert.deepEqual(notifications, []);
});
