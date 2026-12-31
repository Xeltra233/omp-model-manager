// provider-registrar.ts
//
// StoredProvider → pi 的 ProviderConfig → pi.registerProvider 的统一桥梁。
//
// 设计要点：
//   - factory 阶段只注册无需本地 server 的 catalog 配置；session_start 再激活代理 transport。
//   - reconcileProvider 是保存后的完整 runtime 同步入口，统一处理 register/unregister 与回滚。
//   - getClientHeadersForProfile 在这里调，把客户端请求头 profile 翻译成模型级 headers。

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { buildModelThinkingConfig } from "./anthropic-thinking.ts";
import { isBuiltinProviderId } from "./builtin-model-catalog.ts";
import { mergeCompatSettings } from "./compat-settings.ts";
import { formatUnknownError } from "./common.ts";
import { t } from "./i18n.ts";
import {
	getLocalProxyBaseUrl,
	getResponsesBaseUrl,
	getProviderHttpProxyUrl,
	isProviderHttpProxyEnabled,
	removeProviderLocalProxyRoutes,
	restoreProviderLocalProxyRoutes,
	snapshotProviderLocalProxyRoutes,
	type ProviderProxyRoute,
	type ProxyRequestHeaderProvider,
} from "./local-proxy-service.ts";
import { getCodexRequestHeaders, stripCodexDynamicHeaders } from "./codex-compat.ts";
import { getOpenCodeRuntimeHeaders, stripOpenCodeRuntimeHeaders } from "./opencode-compat.ts";
import { getClientHeadersForProfile, mergeModelRequestHeaders, resolveClientHeaderProfile } from "./presets/client-headers.ts";
import { resolveRuntimeBaseUrl } from "./runtime-base-url.ts";
import { CODEX_SESSION_HEADER_NAME } from "./types.ts";
import type {
	ApiKind,
	BuiltInClientHeaderProfileId,
	CompatSettings,
	StateDocument,
	StoredClientHeaderCapture,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
} from "./types.ts";

// pi 的 ProviderConfig 类型从 d.ts 拿；这里用结构兼容 + as any 避免拉太多内部类型。
// 关键字段：name / baseUrl / apiKey / api / authHeader / models
type ProviderConfig = Parameters<ExtensionAPI["registerProvider"]>[1];
type ProviderModelConfig = NonNullable<ProviderConfig["models"]>[number];

const REGISTERED_PROVIDER_CONFIGS = new Map<string, ProviderConfig>();

// OMP 的 pi.setModel 即使重选同一模型也会追加 default 档的 model_change。
// 只同步已选模型的连接参数和图片上限，保留宿主恢复的档位、思考深度及会话级覆盖。
export async function refreshActiveModelTransport(
	pi: ExtensionAPI,
	active: NonNullable<ExtensionContext["model"]>,
	registry: ExtensionContext["modelRegistry"],
	changedHeaders = false,
): Promise<void> {
	const next = registry.find(active.provider, active.id);
	if (!next || next === active || next.provider !== active.provider || next.id !== active.id) return;
	// 图片张数与地址无关；恢复继承时也要清除当前模型上的旧覆盖。
	if (active.imageCountBudget !== next.imageCountBudget) {
		if (next.imageCountBudget === undefined) delete active.imageCountBudget;
		else active.imageCountBudget = next.imageCountBudget;
	}
	if (!changedHeaders && next.baseUrl === active.baseUrl) return;
	if (next.api !== active.api) {
		// 编辑接入切换协议时，仍需宿主重新初始化模型。
		await pi.setModel(next);
		return;
	}
	active.baseUrl = next.baseUrl;
	active.preferWebsockets = next.preferWebsockets;
	active.headers = next.headers;
	active.resolveHeaders = next.resolveHeaders;
	active.compat = next.compat;
	active.compatConfig = next.compatConfig;
}

function buildProviderConfig(
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>> = {},
): ProviderConfig {
	const runtimeBaseUrl = resolveRuntimeBaseUrl(provider.api, provider.baseUrl);
	return buildProviderConfigWithBaseUrl(provider, runtimeBaseUrl, requestHeaderProfiles, clientHeaderCaptures);
}

function buildProviderConfigWithBaseUrl(
	provider: StoredProvider,
	runtimeBaseUrl: string,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>,
	modelRuntimeBaseUrls: ReadonlyMap<string, string> = new Map(),
): ProviderConfig {
	const apiKey = provider.apiKey?.trim();
	return {
		name: provider.name,
		baseUrl: runtimeBaseUrl,
		...(apiKey ? { apiKey } : {}),
		api: provider.api,
		headers: provider.headers,
		authHeader: provider.authHeader,
		models: provider.models.map((model) => buildModelConfig(
			provider,
			model,
			requestHeaderProfiles,
			clientHeaderCaptures,
			modelRuntimeBaseUrls.get(model.id),
		)),
	};
}

async function buildRuntimeProviderConfig(
	providerId: string,
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>> = {},
): Promise<ProviderConfig> {
	const upstreamRuntimeBaseUrl = resolveRuntimeBaseUrl(provider.api, provider.baseUrl);
	removeProviderLocalProxyRoutes(providerId);
	const proxyUrl = isProviderHttpProxyEnabled(provider) ? getProviderHttpProxyUrl(provider) : undefined;
	const headerProvider = buildCodexHeaderProvider(provider);
	const runtimeBaseUrl = proxyUrl
		? await getLocalProxyBaseUrl(providerId, upstreamRuntimeBaseUrl, proxyUrl, headerProvider)
		: upstreamRuntimeBaseUrl;
	const modelRuntimeBaseUrls = new Map<string, string>();
	for (const model of provider.models) {
		const upstreamModelBaseUrl = resolveModelRuntimeBaseUrl(provider, model);
		if ((model.api ?? provider.api) === "openai-responses" && model.preferWebsockets !== false) {
			const baseUrl = upstreamModelBaseUrl ?? resolveRuntimeBaseUrl("openai-responses", provider.baseUrl);
			modelRuntimeBaseUrls.set(model.id, await getResponsesBaseUrl(providerId, model.id, baseUrl, proxyUrl, headerProvider));
		} else if (proxyUrl && upstreamModelBaseUrl) {
			const routeId = `${providerId}/model/${model.id}`;
			modelRuntimeBaseUrls.set(model.id, await getLocalProxyBaseUrl(routeId, upstreamModelBaseUrl, proxyUrl, headerProvider));
		}
	}
	return buildProviderConfigWithBaseUrl(
		provider,
		runtimeBaseUrl,
		requestHeaderProfiles,
		clientHeaderCaptures,
		modelRuntimeBaseUrls,
	);
}

/**
 * 为需要 Codex 会话标识的接入点准备动态请求头提供者。
 *
 * 只有 openai-responses + codex-cli profile 才需要：其余接入点的会话头要么由 pi 自己
 * 处理，要么没有这类头。返回 undefined 表示该接入点不需要本地代理补头。
 */
function buildCodexHeaderProvider(provider: StoredProvider): ProxyRequestHeaderProvider | undefined {
	if (!provider.managed) return undefined;
	if (provider.api !== "openai-responses") return undefined;
	if (resolveClientHeaderProfile(provider.clientHeaderProfile, provider.api) !== "codex-cli") return undefined;
	return getCodexRequestHeaders;
}

function asManagedApi(value: string | undefined, fallback: ApiKind): ApiKind {
	if (value === "openai-completions" || value === "openai-responses"
		|| value === "anthropic-messages" || value === "google-generative-ai") return value;
	return fallback;
}

function resolveModelRuntimeBaseUrl(provider: StoredProvider, model: StoredModel): string | undefined {
	if (!model.baseUrl) return undefined;
	return resolveRuntimeBaseUrl(asManagedApi(model.api, provider.api), model.baseUrl);
}

export function buildModelRequestHeaders(
	provider: StoredProvider,
	model: StoredModel,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>,
): Record<string, string> | undefined {
	if (!provider.managed) return model.headers ? { ...model.headers } : undefined;
	const customHeaders = provider.clientHeaderProfile === "custom"
		? resolveProviderCustomHeaders(provider, requestHeaderProfiles)
		: {};
	const effectiveApi = asManagedApi(model.api, provider.api);
	const effectiveCompat = mergeCompatSettings(provider.compat, model.compat);
	const profileHeaders = getClientHeadersForProfile(
		provider.clientHeaderProfile,
		effectiveApi,
		customHeaders,
		clientHeaderCaptures,
		effectiveCompat,
		model.contextWindow,
	);
	const merged = mergeModelRequestHeaders(model.headers, profileHeaders);
	if (provider.clientHeaderProfile === "opencode") return stripOpenCodeRuntimeHeaders(merged);
	if (effectiveApi !== "openai-responses") return merged;
	if (resolveClientHeaderProfile(provider.clientHeaderProfile, effectiveApi) !== "codex-cli") return merged;
	// 会话级 Codex 标识（session-id / thread-id / window-id / installation-id）随进程
	// 或会话变化，且必须与 body 的 client_metadata 同源。models.yml 里的静态 headers
	// 会被 pi 在启动时读入并全程复用，写进去就冻结成常量、与 body 不一致，所以这些键
	// 一律不落 yaml，改由本地代理在转发时按当前会话标识注入。
	return stripCodexDynamicHeaders(merged);
}

/**
 * 模型级 compat 的最终形态，registerProvider 与 models.yml 写回共用。
 *
 * codex profile 额外挂上 `promptCacheSessionHeader`：会话标识头交给 pi 每次请求填当前
 * 会话 UUID，避免把一次性 UUID 冻结进静态配置。
 */
export function buildModelCompatConfig(
	provider: StoredProvider,
	model: StoredModel,
): CompatSettings | undefined {
	const merged = mergeCompatSettings(provider.compat, model.compat);
	const effectiveApi = asManagedApi(model.api, provider.api);
	if (effectiveApi === "openai-responses"
		&& resolveClientHeaderProfile(provider.clientHeaderProfile, effectiveApi) === "codex-cli") {
		return { ...(merged ?? {}), promptCacheSessionHeader: CODEX_SESSION_HEADER_NAME };
	}
	return merged;
}

function buildModelConfig(
	provider: StoredProvider,
	model: StoredModel,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>,
	runtimeBaseUrl?: string,
): ProviderModelConfig {
	let compat = buildModelCompatConfig(provider, model);
	// OMP 19.7 默认按 Claude Code 组装自定义 Messages 请求。仅在运行时允许
	// 非官方网关接受模板 UA；宿主仍决定认证、官方服务的受保护头和显式禁用项。
	if (provider.managed && provider.clientHeaderProfile === "opencode"
		&& (model.api ?? provider.api) === "anthropic-messages" && compat?.allowAnthropicHeaderOverrides === undefined) {
		compat = { ...compat, allowAnthropicHeaderOverrides: true };
	}
	return {
		id: model.id,
		name: model.name ?? model.id,
		api: model.api as ProviderModelConfig["api"],
		baseUrl: runtimeBaseUrl ?? resolveModelRuntimeBaseUrl(provider, model),
		reasoning: model.reasoning,
		// The loopback hop speaks SSE; only the upstream hop negotiates WS.
		...((model.api ?? provider.api) === "openai-responses" ? { preferWebsockets: false } : {}),
		// [喵喵喵]: OMP 按模型里的 thinking.mode 决定 anthropic 发 adaptive 还是 budget。
		// 动态注册时丢掉它，Claude 4.7+ 会退回 legacy thinking 并 400。
		thinking: buildModelThinkingConfig(
			model.api || provider.api,
			model.id,
			model.reasoning,
			model.thinking,
		) as ProviderModelConfig["thinking"],
		thinkingLevelMap: model.thinkingLevelMap,
		input: model.input,
		...(model.imageCountBudget !== undefined ? { imageCountBudget: model.imageCountBudget } : {}),
		cost: model.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		headers: buildModelRequestHeaders(provider, model, requestHeaderProfiles, clientHeaderCaptures),
		compat: compat as ProviderModelConfig["compat"],
	};
}

function resolveProviderCustomHeaders(
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
): Record<string, string> {
	const profileId = provider.requestHeaderProfileId;
	if (profileId && requestHeaderProfiles[profileId]) return requestHeaderProfiles[profileId].headers;
	return provider.customClientHeaders ?? {};
}

/** 注销本扩展实际注册的动态 provider，并同步清理代理路由和回滚快照。 */
export function unregisterManagedProvider(pi: ExtensionAPI, providerId: string): void {
	removeProviderLocalProxyRoutes(providerId);
	const wasRegistered = REGISTERED_PROVIDER_CONFIGS.delete(providerId);
	if (wasRegistered) pi.unregisterProvider(providerId);
}

async function canRegisterManagedProvider(providerId: string, provider: StoredProvider): Promise<boolean> {
	return provider.managed && provider.models.length > 0 && !(await isBuiltinProviderId(providerId));
}

function replaceManagedProviderConfig(
	pi: ExtensionAPI,
	providerId: string,
	nextConfig: ProviderConfig,
	previousRoutes: ReadonlyMap<string, ProviderProxyRoute>,
): void {
	const previousConfig = REGISTERED_PROVIDER_CONFIGS.get(providerId);
	try {
		if (previousConfig) pi.unregisterProvider(providerId);
		pi.registerProvider(providerId, nextConfig);
		REGISTERED_PROVIDER_CONFIGS.set(providerId, nextConfig);
	} catch (error) {
		restoreProviderLocalProxyRoutes(providerId, previousRoutes);
		let rollbackError: unknown;
		try {
			if (previousConfig) {
				pi.unregisterProvider(providerId);
				pi.registerProvider(providerId, previousConfig);
				REGISTERED_PROVIDER_CONFIGS.set(providerId, previousConfig);
			} else {
				REGISTERED_PROVIDER_CONFIGS.delete(providerId);
			}
		} catch (restoreError) {
			rollbackError = restoreError;
		}
		const rollbackNote = rollbackError
			? t("；恢复上一版 runtime 也失败：{error}", { error: formatUnknownError(rollbackError) })
			: previousConfig
				? t("；已恢复上一版 runtime")
				: t("；新配置未注册到当前 runtime");
		throw new Error(`${formatUnknownError(error)}${rollbackNote}`);
	}
}

/** 同步一个 provider 到当前会话 transport。新配置会先完整构建；替换失败时恢复上一版动态配置。 */
export async function reconcileProvider(
	pi: ExtensionAPI,
	providerId: string,
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>> = {},
	ctx?: ExtensionContext,
): Promise<void> {
	// registerProvider 的 models 会整体替换目录；内置 provider 必须保留 Pi 已合成的完整目录。
	if (!(await canRegisterManagedProvider(providerId, provider))) {
		unregisterManagedProvider(pi, providerId);
		return;
	}

	const previousRoutes = snapshotProviderLocalProxyRoutes(providerId);
	let nextConfig: ProviderConfig;
	try {
		nextConfig = await buildRuntimeProviderConfig(providerId, provider, requestHeaderProfiles, clientHeaderCaptures);
		// 注册时合并在接入级，直连、代理和 WS 共用；不写入静态模型或启动目录。
		if (provider.clientHeaderProfile === "opencode" && ctx) {
			nextConfig.headers = mergeModelRequestHeaders(stripOpenCodeRuntimeHeaders(provider.headers), getOpenCodeRuntimeHeaders(ctx));
		}
	} catch (error) {
		restoreProviderLocalProxyRoutes(providerId, previousRoutes);
		throw error;
	}
	replaceManagedProviderConfig(pi, providerId, nextConfig, previousRoutes);
}

async function reconcileProviderCatalog(
	pi: ExtensionAPI,
	providerId: string,
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>,
): Promise<void> {
	if (!(await canRegisterManagedProvider(providerId, provider))) {
		unregisterManagedProvider(pi, providerId);
		return;
	}
	const previousRoutes = snapshotProviderLocalProxyRoutes(providerId);
	removeProviderLocalProxyRoutes(providerId);
	const nextConfig = buildProviderConfig(provider, requestHeaderProfiles, clientHeaderCaptures);
	replaceManagedProviderConfig(pi, providerId, nextConfig, previousRoutes);
}

type StateProviderReconciler = (
	pi: ExtensionAPI,
	providerId: string,
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>,
) => Promise<void>;

async function reconcileAllFromState(
	pi: ExtensionAPI,
	document: StateDocument,
	reconcile: StateProviderReconciler,
): Promise<string[]> {
	const warnings: string[] = [];
	const activeProviderIds = new Set(
		[...document.managedProviderIds].filter((providerId) => document.providers[providerId]?.managed),
	);
	for (const providerId of REGISTERED_PROVIDER_CONFIGS.keys()) {
		if (!activeProviderIds.has(providerId)) unregisterManagedProvider(pi, providerId);
	}
	for (const [providerId, provider] of Object.entries(document.providers)) {
		try {
			await reconcile(pi, providerId, provider, document.requestHeaderProfiles, document.clientHeaderCaptures);
		} catch (error) {
			warnings.push(`${providerId}: ${formatUnknownError(error)}`);
		}
	}
	return warnings;
}

/** factory 阶段仅注册模型 catalog，不启动长生命周期本地代理。 */
export async function registerCatalogFromState(pi: ExtensionAPI, document: StateDocument): Promise<string[]> {
	return reconcileAllFromState(pi, document, reconcileProviderCatalog);
}

/** session_start 激活当前 state 的完整 provider transport。 */
export async function registerAllFromState(pi: ExtensionAPI, document: StateDocument, ctx: ExtensionContext): Promise<string[]> {
	return reconcileAllFromState(pi, document, (...args) => reconcileProvider(...args, ctx));
}
