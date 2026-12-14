// codex-compat.ts
//
// Codex 客户端兼容增强：让选择 Codex 请求头 profile 的 OpenAI Responses 接入
// 具备真实 codex CLI 的会话级标识与 body metadata 信号。
//
// 取证来源（codex 0.172.0 真实客户端，本地抓包 + 上游源码）：
//   - 请求头：session-id / thread-id / x-client-request-id / x-codex-window-id /
//     x-codex-turn-metadata，见 codex-rs/codex-api/src/requests/headers.rs
//     与 codex-rs/core/src/responses_metadata.rs。
//   - body client_metadata 键：x-codex-installation-id / session_id / thread_id /
//     turn_id / root_turn_id / x-codex-window-id / x-codex-turn-metadata。
//   - UUIDv7 形态：真实客户端用时间有序 UUID，同一会话内 session/thread 同值。
//
// 设计：会话级标识在进程内惰性生成一次；每轮 turn 单独生成 turn_id。

import { createHash, randomUUID } from "node:crypto";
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

function randomUuid(): string {
	return randomUUID();
}

export function createCodexSessionIdentity(): CodexSessionIdentity {
	const sessionId = randomUuid();
	const windowNumber = 0;
	return {
		installationId: randomUuid(),
		sessionId,
		threadId: sessionId,
		windowId: `${sessionId}:${windowNumber}`,
		windowNumber,
		contextWindowId: randomUuid(),
		turnCounter: 0,
	};
}

let currentIdentity: CodexSessionIdentity = createCodexSessionIdentity();

export function resetCodexMetadataSession(): void {
	currentIdentity = createCodexSessionIdentity();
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
	const turnId = randomUuid();
	return { turnId, rootTurnId: turnId };
}

/** turn metadata JSON blob，对齐 codex responses_metadata.rs 的字段集合。 */
export function buildCodexTurnMetadata(options: {
	identity: CodexSessionIdentity;
	turnId: string;
	rootTurnId: string;
	modelId: string;
	turnStartedAtUnixMs?: number;
	analyticsEnabled?: boolean;
	turnTrigger?: string;
}): Record<string, unknown> {
	const { identity, turnId, rootTurnId, modelId } = options;
	return {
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
		turn_trigger: options.turnTrigger ?? "user_input",
		sandbox: "none",
		sandbox_mode: "danger-full-access",
		auto_review_enabled: false,
		node_repl_auto_review_required: false,
		node_repl_disabled: false,
		workspaces: {},
		turn_started_at_unix_ms: options.turnStartedAtUnixMs ?? Date.now(),
		analytics_enabled: options.analyticsEnabled ?? true,
		model: modelId,
	};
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
	const turnMetadata = buildCodexTurnMetadata({ identity, turnId, rootTurnId, modelId: model.id });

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
			turnMetadataJson: JSON.stringify(turnMetadata),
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
	return {
		"session-id": sessionId,
		"thread-id": threadId,
		"x-client-request-id": threadId,
		"x-codex-window-id": windowId,
		[INSTALLATION_ID_KEY]: installationId,
	};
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
