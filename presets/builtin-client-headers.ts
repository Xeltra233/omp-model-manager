// OpenCode v2.6.6: packages/core/src/app.ts 和 packages/cli/src/server-process.ts。
// 只存稳定版 CLI 的静态字段，项目和会话标识仅在运行期加入。
export const OPENCODE_CLIENT_HEADERS: Record<string, string> = {
	"user-agent": "opencode/latest/2.6.6/cli",
	"x-opencode-client": "cli",
};

// 其余内置值由私有 request-capture-service 生成；公开插件仅消费脱敏后的值。

export const CLAUDE_CODE_CLIENT_HEADERS: Record<string, string> = {
	"anthropic-beta": "claude-code-20250219,context-1m-2025-08-07,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,effort-2025-11-24,fallback-credit-2026-06-01",
	"anthropic-dangerous-direct-browser-access": "true",
	"anthropic-version": "2023-06-01",
	"user-agent": "claude-cli/2.1.243 (external, sdk-cli)",
	"x-app": "cli",
	"x-stainless-arch": "x64",
	"x-stainless-lang": "js",
	"x-stainless-os": "Windows",
	"x-stainless-package-version": "0.112.1",
	"x-stainless-retry-count": "0",
	"x-stainless-runtime": "node",
	"x-stainless-runtime-version": "v26.3.0",
	"x-stainless-timeout": "300",
};

export const CODEX_CLI_CLIENT_HEADERS: Record<string, string> = {
	// [喵喵喵]: 对齐 codex 0.177.4（上游源码 codex-rs，见 ../codex-compat.ts 顶部）。
	// 会话级标识与 x-codex-turn-metadata 由 ../codex-compat.ts 在运行期生成，
	// 这里只保留进程级不变量，避免把一次性 UUID 当作静态请求头写死。
	// user-agent 形态：{originator}/{version} ({os_type} {os_version}; {arch}) {terminal}。
	"originator": "codex_cli_rs",
	"user-agent": "codex_cli_rs/0.177.4 (Windows 10.0.19045; x86_64) WindowsTerminal",
	"x-codex-beta-features": "remote_compaction_v2",
	"x-codex-exclude": "tools,usage.attribution",
	"x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
};
