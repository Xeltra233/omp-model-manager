// OpenCode v2.6.6: packages/core/src/session/{model-request,affinity}.ts。
// 仅在运行时注册，绝不把宿主会话、文件路径或当前项目写进静态模板。
import { createHash } from "node:crypto";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const runtimeKeys: Record<string, true> = {
	"x-opencode-project": true,
	"x-opencode-session-id": true,
	"x-opencode-parent-session-id": true,
	"x-session-affinity": true,
	"x-session-id": true,
	"x-parent-session-id": true,
	"x-opencode-session": true,
};

export function stripOpenCodeRuntimeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	let filtered: Record<string, string> | undefined;
	for (const key in headers) {
		if (!Object.hasOwn(runtimeKeys, key.toLowerCase())) continue;
		filtered ??= { ...headers };
		delete filtered[key];
	}
	if (!filtered) return headers;
	return Object.keys(filtered).length ? filtered : undefined;
}

// OMP 恢复、分支和子会话都需要从同一宿主 ID 还原同一别名，不能每轮重新随机生成。
function sessionAlias(id: string): string {
	const digest = createHash("sha256").update(`opencode:session:${id}`).digest("hex");
	return `ses_${digest.slice(0, 26)}`;
}

export function getOpenCodeRuntimeHeaders(ctx: ExtensionContext): Record<string, string> {
	const header = ctx.sessionManager.getHeader();
	const current = sessionAlias(ctx.sessionManager.getSessionId());
	// 部分 OMP 分支传入 timestamp_UUID.jsonl，不读取父会话文件。
	const source = header?.parentSession;
	const sourceId = source?.match(/_([\da-f-]{36})\.jsonl$/i)?.[1] ?? source;
	const origin = sourceId ? sessionAlias(sourceId) : undefined;
	const child = ctx.agent?.kind === "sub" || header?.forkTrigger === "task" || header?.forkTrigger === "linked";
	const affinity = origin ?? current;
	return {
		"x-opencode-project": createHash("sha1").update(`directory:${ctx.cwd}`).digest("hex"),
		"x-opencode-session-id": current,
		"x-session-affinity": affinity,
		"x-session-id": affinity,
		"x-opencode-session": affinity,
		...(child && origin ? { "x-opencode-parent-session-id": origin, "x-parent-session-id": origin } : {}),
	};
}
