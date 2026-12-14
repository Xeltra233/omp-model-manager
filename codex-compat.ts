// codex-compat.ts
//
// Codex 客户端兼容增强：让选择 Codex 请求头 profile 的 OpenAI Responses 接入
// 具备真实 codex CLI 的会话级标识与 body metadata 信号。
//
// 取证来源（codex 0.177.4 上游源码 codex-rs）：
//   - originator / user-agent 见 codex-rs/login/src/auth/default_client.rs：
//     `{originator}/{version} ({os_type} {os_version}; {arch}) {terminal}`。
//   - session-id / thread-id 见 codex-api/src/requests/headers.rs；x-client-request-id
//     见 codex-api/src/endpoint/responses.rs。
//   - x-codex-window-id 与 x-codex-turn-metadata 是 responses_metadata.rs
//     compatibility_headers 的投影，body 与请求头发同一份 blob。
//   - x-codex-beta-features / x-codex-exclude / x-codex-exclude-stream-fields
//     见 core/src/client.rs。
//   - body client_metadata 键：x-codex-installation-id / session_id / thread_id /
//     turn_id / root_turn_id / x-codex-window-id / x-codex-turn-metadata。
//   - turn metadata 的 flatten extra 键：model / reasoning_effort。
//   - UUID 形态：thread / session / turn / context_window 是 UUIDv7
//     （protocol/src/thread_id.rs、core/src/session/mod.rs）；
//     installation_id 是持久化的 UUIDv4（runtime-agent-instance/src/installation_id.rs）。
//
// 设计：会话级标识在进程内惰性生成一次；每轮 turn 单独生成 turn_id。

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isObjectRecord } from "./common.ts";
import { resolveClientHeaderProfile } from "./presets/client-headers.ts";
import type { StateDocument } from "./types.ts";

type ActiveModelRef = {
	provider: string;
	id: string;
	api: string;
};

type PayloadRecord = Record<string, unknown>;

const TURN_METADATA_KEY = "x-codex-turn-metadata";
const INSTALLATION_ID_KEY = "x-codex-installation-id";
const WINDOW_ID_KEY = "x-codex-window-id";

/**
 * 本进程最近一次注入的 turn metadata，按会话索引。
 *
 * 真实客户端把同一份 blob 同时放进 body 的 client_metadata 和 x-codex-turn-metadata
 * 请求头。插件的 body 变换先于本地代理转发执行，这里缓存一份供请求头取用，
 * 两边必须字面一致——另生成一份就等于一次请求里出现两套轮次身份。
 */
const pendingTurnMetadata = new Map<string, string>();
const PENDING_TURN_METADATA_LIMIT = 32;

function rememberTurnMetadata(sessionId: string, json: string): void {
	pendingTurnMetadata.delete(sessionId);
	pendingTurnMetadata.set(sessionId, json);
	while (pendingTurnMetadata.size > PENDING_TURN_METADATA_LIMIT) {
		const oldest = pendingTurnMetadata.keys().next();
		if (oldest.done) break;
		pendingTurnMetadata.delete(oldest.value);
	}
}

/**
 * 会话级 Codex 标识集合。真实 codex 一次进程会话内固定不变，
 * 因此这里也只在 session_start / 首次请求时生成。
 */
export interface CodexSessionIdentity {
	installationId: string;
	sessionId: string;
	threadId: string;
	windowId: string;
	windowNumber: number;
	contextWindowId: string;
	/** 单调递增的 turn 计数，决定每轮 turn_id。 */
	turnCounter: number;
}

/**
 * RFC 9562 UUIDv7：真实 codex 的 thread / session / turn / window 标识都是时间有序 UUID。
 * 版本号必须落在 7，否则同一条链路上出现的 v4 一眼就不是官方客户端产物。
 */
function randomUuidV7(): string {
	const bytes = randomBytes(16);
	let timestamp = BigInt(Date.now());
	for (let index = 5; index >= 0; index -= 1) {
		bytes[index] = Number(timestamp & 0xffn);
		timestamp >>= 8n;
	}
	bytes[6] = (bytes[6]! & 0x0f) | 0x70;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createCodexSessionIdentity(): CodexSessionIdentity {
	const sessionId = randomUuidV7();
	const windowNumber = 0;
	return {
		// installation_id 是装机时落盘的 UUIDv4，不随会话刷新。
		installationId: randomUUID(),
		sessionId,
		threadId: sessionId,
		windowId: `${sessionId}:${windowNumber}`,
		windowNumber,
		contextWindowId: randomUuidV7(),
		turnCounter: 0,
	};
}

let currentIdentity: CodexSessionIdentity = createCodexSessionIdentity();

export function resetCodexMetadataSession(): void {
	currentIdentity = createCodexSessionIdentity();
	pendingTurnMetadata.clear();
}

export function getCodexSessionIdentity(): CodexSessionIdentity {
	return currentIdentity;
}

/** 会话内稳定的 analyze 用标识；同一会话内多次请求返回一致结果。 */
function identityFor(identity: CodexSessionIdentity) {
	return {
		installationId: identity.installationId,
		sessionId: identity.sessionId,
		threadId: identity.threadId,
		windowId: identity.windowId,
	};
}

function identityForHostSession(identity: CodexSessionIdentity, hostSessionId?: string): CodexSessionIdentity {
	if (!hostSessionId) return identity;
	return {
		...identity,
		sessionId: hostSessionId,
		threadId: hostSessionId,
		windowId: `${hostSessionId}:${identity.windowNumber}`,
	};
}

function isPayloadRecord(payload: unknown): payload is PayloadRecord {
	return isObjectRecord(payload);
}

/**
 * 生成一轮 turn 的标识。真实 codex 每轮请求新 turn_id，
 * 且 root_turn_id 等于该轮 turn_id（首轮）。
 */
export function nextCodexTurnIdentity(identity: CodexSessionIdentity = currentIdentity): { turnId: string; rootTurnId: string } {
	identity.turnCounter += 1;
	const turnId = randomUuidV7();
	return { turnId, rootTurnId: turnId };
}

/** turn metadata JSON blob，对齐 codex responses_metadata.rs 的字段集合。 */
/**
 * turn metadata JSON blob，字段与顺序对齐 codex responses_metadata.rs 的
 * CodexTurnMetadataPayload：结构体字段在前，flatten 的 extra（model /
 * reasoning_effort）在后，空的可选键整键省略。
 */
export function buildCodexTurnMetadata(options: {
	identity: CodexSessionIdentity;
	turnId: string;
	rootTurnId: string;
	modelId: string;
	reasoningEffort?: string;
	turnStartedAtUnixMs?: number;
	analyticsEnabled?: boolean;
	turnTrigger?: string;
}): Record<string, unknown> {
	const { identity, turnId, rootTurnId, modelId } = options;
	const metadata: Record<string, unknown> = {
		installation_id: identity.installationId,
		session_id: identity.sessionId,
		thread_id: identity.threadId,
		agent_name: "/root",
		turn_id: turnId,
		window_id: identity.windowId,
		window_number: identity.windowNumber,
		context_window_id: identity.contextWindowId,
		request_kind: "turn",
		history_initialization: "new",
		root_turn_id: rootTurnId,
		thread_source: "user",
		// 交互式 TUI 的普通用户轮次上报 "user"；"user_input" 只存在于更早的版本。
		turn_trigger: options.turnTrigger ?? "user",
		sandbox: "none",
		sandbox_mode: "danger-full-access",
		auto_review_enabled: false,
		node_repl_auto_review_required: false,
		node_repl_disabled: false,
		// workspaces 为空时真实客户端整键省略，不发空对象。
		turn_started_at_unix_ms: options.turnStartedAtUnixMs ?? Date.now(),
		analytics_enabled: options.analyticsEnabled ?? true,
		model: modelId,
	};
	if (options.reasoningEffort) metadata.reasoning_effort = options.reasoningEffort;
	return metadata;
}

/** 真实客户端把本轮生效的 reasoning effort 写进 turn metadata 的 extra 键。 */
function readReasoningEffort(payload: PayloadRecord): string | undefined {
	const reasoning = payload.reasoning;
	if (!isObjectRecord(reasoning)) return undefined;
	const effort = reasoning.effort;
	return typeof effort === "string" && effort.length > 0 ? effort : undefined;
}

/** client_metadata 主体：键集合与真实 codex 抓包一致。 */
export function buildCodexClientMetadata(options: {
	identity: CodexSessionIdentity;
	turnId: string;
	rootTurnId: string;
	turnMetadataJson: string;
}): Record<string, string> {
	const { identity, turnId, rootTurnId, turnMetadataJson } = options;
	return {
		root_turn_id: rootTurnId,
		[INSTALLATION_ID_KEY]: identity.installationId,
		session_id: identity.sessionId,
		thread_id: identity.threadId,
		[WINDOW_ID_KEY]: identity.windowId,
		[TURN_METADATA_KEY]: turnMetadataJson,
		turn_id: turnId,
	};
}

/** Codex profile 判定：仅 openai-responses + codex-cli profile 生效。 */
export function isCodexProfileModel(model: ActiveModelRef | undefined, state: StateDocument): boolean {
	if (!model) return false;
	if (model.api !== "openai-responses") return false;
	const provider = state.providers[model.provider];
	if (!provider) return false;
	return resolveClientHeaderProfile(provider.clientHeaderProfile, "openai-responses") === "codex-cli";
}

/**
 * 注入 codex body 信号：client_metadata + 固定形态字段。
 *
 * 只补客户端形态，不改写用户输入内容：
 *   - client_metadata（真实 codex 每请求必带）
 *   - store:false（ChatGPT Codex Responses 拒绝 store:true）
 *   - include:["reasoning.encrypted_content"]
 *   - prompt_cache_key（复用会话 session id，真实 codex 同值）
 *   - stream / tool_choice / parallel_tool_calls 保持服务端要求的最小形态
 */
export function injectCodexMetadata(
	payload: unknown,
	model: ActiveModelRef | undefined,
	state: StateDocument,
	hostSessionId?: string,
): PayloadRecord | undefined {
	if (!model || model.api !== "openai-responses") return undefined;
	if (!isPayloadRecord(payload)) return undefined;
	if (payload.model !== model.id) return undefined;
	if (!isCodexProfileModel(model, state)) return undefined;

	// 用宿主的会话 id 覆盖插件侧生成的 UUID：pi 会把同一个值填进 session-id 头
	// （compat.promptCacheSessionHeader），头与 body 必须同源，否则同一次请求里出现
	// 两套身份，正是中间层判定「非官方客户端」的信号。
	const base = currentIdentity;
	const identity = identityForHostSession(base, hostSessionId);
	const { turnId, rootTurnId } = nextCodexTurnIdentity(base);
	const reasoningEffort = readReasoningEffort(payload);
	const turnMetadata = buildCodexTurnMetadata({
		identity,
		turnId,
		rootTurnId,
		modelId: model.id,
		...(reasoningEffort ? { reasoningEffort } : {}),
	});
	const turnMetadataJson = JSON.stringify(turnMetadata);
	// 同一份 blob 留给请求头复用：真实客户端 body 的 client_metadata 与
	// x-codex-turn-metadata 请求头字面相同。
	rememberTurnMetadata(identity.sessionId, turnMetadataJson);

	const next: PayloadRecord = {
		...payload,
		// 真实 codex 固定带这三个字段；缺任何一个都会让中间层的客户端指纹对不上。
		tool_choice: "auto",
		parallel_tool_calls: true,
		store: false,
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: identity.sessionId,
		client_metadata: buildCodexClientMetadata({
			identity,
			turnId,
			rootTurnId,
			turnMetadataJson,
		}),
	};
	return next;
}

/**
 * 每请求的 Codex 请求头。真实 codex 的会话标识随进程固定，
 * turn 级标识（x-codex-turn-metadata）每轮变化，因此由 body 注入同步产出。
 */
export function getCodexRequestHeaders(hostSessionId?: string): Record<string, string> {
	const identity = identityForHostSession(currentIdentity, hostSessionId);
	const { installationId, sessionId, threadId, windowId } = identityFor(identity);
	const headers: Record<string, string> = {
		"session-id": sessionId,
		"thread-id": threadId,
		"x-client-request-id": threadId,
		"x-codex-window-id": windowId,
		[INSTALLATION_ID_KEY]: installationId,
	};
	// 取本请求 body 侧刚写下的同一份 blob；取不到就省略，绝不临时另生成一份。
	const turnMetadata = pendingTurnMetadata.get(sessionId);
	if (turnMetadata) headers[TURN_METADATA_KEY] = turnMetadata;
	return headers;
}

/**
 * 请求头里属于「会话级动态标识」的键。
 *
 * 这些值必须与同一请求 body 的 `client_metadata` 一致，并且随会话变化。
 * models.yml 里的静态 headers 会被 pi 在进程启动时一次性加载并在整个进程内
 * 复用，写进去就等于把一次性 UUID 冻结成常量（实测：yaml 的 session-id 与
 * body 的 session_id 不同源，一次请求里出现两套身份）。所以这些键不落 yaml，
 * 由本地代理在转发时按当前进程的会话标识注入。
 */
export const CODEX_DYNAMIC_HEADER_KEYS: readonly string[] = [
	"session-id",
	"thread-id",
	"x-client-request-id",
	"x-codex-window-id",
	INSTALLATION_ID_KEY,
	TURN_METADATA_KEY,
];

const DYNAMIC_HEADER_KEY_SET = new Set(CODEX_DYNAMIC_HEADER_KEYS);

/** 判断一个请求头名是否属于会话级动态标识（大小写不敏感）。 */
export function isCodexDynamicHeaderKey(name: string): boolean {
	return DYNAMIC_HEADER_KEY_SET.has(name.toLowerCase());
}

/** 从一组请求头里剔除会话级动态标识，只留可安全写入 models.yml 的静态头。 */
export function stripCodexDynamicHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const kept: Record<string, string> = {};
	let has = false;
	for (const [key, value] of Object.entries(headers)) {
		if (isCodexDynamicHeaderKey(key)) continue;
		kept[key] = value;
		has = true;
	}
	return has ? kept : undefined;
}

/** 会话标识派生一个稳定的短指纹，供日志/诊断用（不含原始 UUID）。 */
export function codexIdentityFingerprint(identity: CodexSessionIdentity = currentIdentity): string {
	return createHash("sha256").update(`${identity.installationId}:${identity.sessionId}`).digest("hex").slice(0, 12);
}
