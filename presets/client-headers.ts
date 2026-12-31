// 客户端请求头的静态部分，供模型配置、模型列表和运行时注册共用。

import { cloneStringRecord, hasStringRecordEntries } from "../common.ts";
import { t } from "../i18n.ts";
import type { ApiKind, BuiltInClientHeaderProfileId, ClientHeaderProfileId, CompatSettings, StoredClientHeaderCapture } from "../types.ts";
import { CLAUDE_CODE_CLIENT_HEADERS, CODEX_CLI_CLIENT_HEADERS, OPENCODE_CLIENT_HEADERS } from "./builtin-client-headers.ts";

const ANTHROPIC_INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const ANTHROPIC_CONTEXT_1M_BETA = "context-1m-2025-08-07";


export function getClientHeaderProfileLabel(profile: ClientHeaderProfileId): string {
	if (profile === "recommended") return t("自动推荐");
	if (profile === "disabled") return t("不添加");
	if (profile === "custom") return t("自定义请求头");
	if (profile === "opencode") return "OpenCode";
	return profile === "claude-code" ? "ClaudeCode" : "Codex";
}

function removeAnthropicBetaFeature(headers: Record<string, string>, feature: string): void {
	const betaHeaderKey = Object.keys(headers).find((name) => name.toLowerCase() === "anthropic-beta");
	if (!betaHeaderKey) return;
	const retained = headers[betaHeaderKey]!
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value && value !== feature);
	if (retained.length > 0) headers[betaHeaderKey] = retained.join(",");
	else delete headers[betaHeaderKey];
}

function addAnthropicBetaFeature(headers: Record<string, string>, feature: string): void {
	const betaHeaderKey = Object.keys(headers).find((name) => name.toLowerCase() === "anthropic-beta") ?? "anthropic-beta";
	const current = headers[betaHeaderKey];
	if (!current) {
		headers[betaHeaderKey] = feature;
		return;
	}
	const list = current
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	if (!list.includes(feature)) {
		list.push(feature);
		headers[betaHeaderKey] = list.join(",");
	}
}

function cloneHeadersForCompat(
	headers: Record<string, string>,
	api: ApiKind,
	compat?: CompatSettings,
	contextWindow?: number,
): Record<string, string> {
	const cloned = cloneStringRecord(headers);
	if (api === "anthropic-messages") {
		if (compat?.forceAdaptiveThinking === true) {
			removeAnthropicBetaFeature(cloned, ANTHROPIC_INTERLEAVED_THINKING_BETA);
		}
		const wants1m = compat?.claudeCode1mContext === true;
		const is1mWindow = typeof contextWindow === "number" && contextWindow >= 1_000_000;
		if (wants1m && is1mWindow) {
			addAnthropicBetaFeature(cloned, ANTHROPIC_CONTEXT_1M_BETA);
		} else {
			removeAnthropicBetaFeature(cloned, ANTHROPIC_CONTEXT_1M_BETA);
		}
	}
	return cloned;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
	const normalized = name.toLowerCase();
	for (const existingName of Object.keys(headers)) {
		if (existingName.toLowerCase() === normalized) delete headers[existingName];
	}
}

/** 模型原生 headers 先保留，插件 profile 对同名字段拥有最终覆盖权。 */
export function mergeModelRequestHeaders(
	nativeHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const merged = cloneStringRecord(nativeHeaders);
	for (const [name, value] of Object.entries(profileHeaders ?? {})) {
		deleteHeaderCaseInsensitive(merged, name);
		merged[name] = value;
	}
	return hasStringRecordEntries(merged) ? merged : undefined;
}

/** 读取 models.json 时剥离当前 profile 管理的字段，避免把生成值误当作用户原生 headers。 */
export function stripManagedClientHeaders(
	storedHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const nativeHeaders = cloneStringRecord(storedHeaders);
	for (const name of Object.keys(profileHeaders ?? {})) deleteHeaderCaseInsensitive(nativeHeaders, name);
	return hasStringRecordEntries(nativeHeaders) ? nativeHeaders : undefined;
}

function getRecommendedClientHeaderProfile(api: ApiKind): ClientHeaderProfileId {
	if (api === "anthropic-messages") return "claude-code";
	if (api === "openai-completions" || api === "openai-responses") return "codex-cli";
	return "disabled";
}

export function resolveClientHeaderProfile(profile: ClientHeaderProfileId, api: ApiKind): ClientHeaderProfileId {
	return profile === "recommended" ? getRecommendedClientHeaderProfile(api) : profile;
}

export function getClientHeadersForProfile(
	profile: ClientHeaderProfileId,
	api: ApiKind,
	customHeaders: Record<string, string>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>> = {},
	compat?: CompatSettings,
	contextWindow?: number,
): Record<string, string> | undefined {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (resolved === "disabled") return undefined;
	if (resolved === "opencode") {
		// 抓包中的项目、会话、鉴权均不能成为下一次请求的常量。
		const headers = { ...OPENCODE_CLIENT_HEADERS };
		for (const [key, value] of Object.entries(clientHeaderCaptures.opencode?.headers ?? {})) {
			const name = key.toLowerCase();
			if (Object.hasOwn(headers, name) && value) headers[name] = value;
		}
		return headers;
	}
	if (resolved === "claude-code") {
		const headers = hasStringRecordEntries(clientHeaderCaptures[resolved]?.headers)
			? clientHeaderCaptures[resolved]!.headers
			: CLAUDE_CODE_CLIENT_HEADERS;
		return cloneHeadersForCompat(headers, api, compat, contextWindow);
	}
	if (resolved === "codex-cli") {
		const headers = hasStringRecordEntries(clientHeaderCaptures[resolved]?.headers)
			? clientHeaderCaptures[resolved]!.headers
			: CODEX_CLI_CLIENT_HEADERS;
		return cloneStringRecord(headers);
	}
	return hasStringRecordEntries(customHeaders) ? cloneHeadersForCompat(customHeaders, api, compat, contextWindow) : undefined;
}
export function getClientHeaderProfileDisplay(profile: ClientHeaderProfileId, api: ApiKind): string {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (profile === "recommended") {
		return `${getClientHeaderProfileLabel("recommended")} → ${getClientHeaderProfileLabel(resolved)}`;
	}
	return getClientHeaderProfileLabel(profile);
}
