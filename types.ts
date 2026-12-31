// omp-model-manager 类型定义。
// 命名约定：
//   Stored*  → models.yml/models.json 与 state.json metadata 合成后的运行时视图
//   *Draft   → TUI 编辑器中可变中间态
//   *Outcome → 异步流程结果联合类型

// ========== 基础枚举 ==========

export type ApiKind = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type ModelInputKind = "text" | "image";
export const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/**
 * codex-cli profile 让 pi 自己填会话标识用的请求头名。
 *
 * 选 `session-id`：pi 在每次请求把它设成当前会话 UUID，而同一个 UUID 也直接进了 body 的
 * `prompt_cache_key` 与 `client_metadata.session_id`，头与 body 天然同源。
 */
export const CODEX_SESSION_HEADER_NAME = "session-id";

export type ThinkingLevel = (typeof ALL_THINKING_LEVELS)[number];
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;
export type ReasoningMode = "enabled" | "disabled";
export type AnthropicThinkingProtocol = "adaptive" | "legacy";
export type ThinkingControlMode = "effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort";
export type OpenAIChatCompatibilityMode = "standard" | "compatible";
export const BUILT_IN_CLIENT_HEADER_PROFILES = ["claude-code", "opencode", "codex-cli"] as const;
export type BuiltInClientHeaderProfileId = (typeof BUILT_IN_CLIENT_HEADER_PROFILES)[number];
export type ClientHeaderProfileId = "recommended" | "disabled" | BuiltInClientHeaderProfileId | "custom";
export type CompatSettings = Record<string, unknown>;
export type OpenAIServiceTier = "priority" | "ultrafast";

export const DEFAULT_PROVIDER_HTTP_PROXY_URL = "http://127.0.0.1:7890";

// ========== 持久配置合成 schema ==========

export interface TokenCostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface TokenCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: TokenCostTier[];
}

export interface StoredRequestHeaderProfile {
	name: string;
	headers: Record<string, string>;
}

export interface StoredClientHeaderCapture {
	capturedAt: string;
	headers: Record<string, string>;
}

export interface ModelThinkingConfig {
	mode: ThinkingControlMode;
	efforts?: string[];
	defaultLevel?: string;
	effortMap?: Record<string, string>;
	supportsDisplay?: boolean;
	requiresEffort?: boolean;
	[key: string]: unknown;
}

export interface StoredModel {
	id: string;
	/** 仅保存相对 provider 默认值的显式模型级覆盖。 */
	api?: string;
	baseUrl?: string;
	/** 不含插件请求头 profile 所管理字段的原生模型请求头。 */
	headers?: Record<string, string>;
	name?: string;
	reasoning: boolean;
	/** OMP 的 thinking 控制模式；mode 决定上游发 adaptive 还是 budget。 */
	thinking?: ModelThinkingConfig;
	thinkingLevelMap?: ThinkingLevelMap;
	input: ModelInputKind[];
	imageCountBudget?: number;
	contextWindow: number;
	maxTokens: number;
	cost: TokenCost;
	/** 旧版模型级请求头字段，仅用于读取旧 state 后折叠到接入级。 */
	clientHeaderProfile?: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders?: Record<string, string>;
	openAIServiceTier?: OpenAIServiceTier;
	/** Managed Responses models prefer WebSocket unless explicitly disabled. */
	preferWebsockets?: boolean;
	compat?: CompatSettings;
}

export interface StoredProvider {
	name: string;
	api: ApiKind;
	baseUrl: string;
	/** 运行时所有权，未接管的原生 Provider 不由插件生成请求头或动态注册。 */
	managed: boolean;
	/** 可省略；认证也可由环境变量、auth.json 或 CLI --api-key 提供。 */
	apiKey?: string;
	/** models.yml/models.json 中不由 TUI 编辑、但必须跨保存和重命名保真的原生字段。 */
	headers?: Record<string, string>;
	compat?: CompatSettings;
	modelOverrides?: Record<string, unknown>;
	authHeader?: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders?: Record<string, string>;
	httpProxyEnabled?: boolean;
	httpProxyUrl?: string;
	models: StoredModel[];
}

export interface StateDocument {
	version: 2;
	fallbackImageCountBudget?: number | "off";
	providers: Record<string, StoredProvider>;
	/** state.json 中明确由插件创建或接管的 Provider ID。 */
	managedProviderIds: string[];
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>;
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>>;
}

// ========== TUI draft（可变中间态） ==========

export interface ProviderDraft {
	providerId: string;
	providerName: string;
	api: ApiKind;
	/** Chat Completions 系统提示词兼容模式；standard 保持 OMP/Pi 默认判断。 */
	openAIChatCompatibilityMode?: OpenAIChatCompatibilityMode;
	baseUrl: string;
	apiKey: string;
	authHeader: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders: Record<string, string>;
	httpProxyEnabled: boolean;
	httpProxyUrl: string;
	selectedIndex: number;
}

export interface ModelDraft {
	providerId: string;
	providerName: string;
	api: ApiKind;
	baseUrl: string;
	apiKey: string;
	authHeader: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders: Record<string, string>;
	httpProxyEnabled: boolean;
	httpProxyUrl: string;
	modelId: string;
	modelName: string;
	inputKinds: ModelInputKind[];
	imageCountBudget?: number;
	reasoningMode: ReasoningMode;
	anthropicThinkingProtocol?: AnthropicThinkingProtocol;
	contextWindow: number;
	maxTokens: number;
	openAIServiceTier?: OpenAIServiceTier;
	/** Managed Responses models prefer WebSocket unless explicitly disabled. */
	preferWebsockets?: boolean;
	claudeCode1mContext?: boolean;
	selectedIndex: number;
}

export interface RequestHeaderProfileDraft {
	profileId: string;
	profileName: string;
	headers: Record<string, string>;
	selectedIndex: number;
}

// ========== 异步流程结果 ==========

export type ModelListFetchOutcome =
	| { status: "loaded"; modelIds: string[] }
	| { status: "failed"; message: string }
	| { status: "cancelled" };

// ========== 常量 ==========

export const ZERO_COST: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
