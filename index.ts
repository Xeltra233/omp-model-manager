// omp-model-manager 主入口
//
// factory 阶段（OMP 会等待）读取配置并注册模型 catalog，但不启动长生命周期本地代理。
// session_start 再激活完整 provider transport，session_shutdown 幂等关闭代理服务。
//
// models.yml 与 models.json 是模型定义权威来源；state.json 保存请求头 profile、抓包缓存、service_tier 等插件元数据。
// 启动期通知用 session_start 事件 + ctx.ui.notify（factory 期没有 ctx）。
//
// 命令：
//   /omp-model-manager (主命令)
//   /model-manager     (兼容别名)
//   /omm               (短别名)

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { formatUnknownError } from "./common.ts";
import { DEFAULT_UI_LANGUAGE, joinLocalizedList, setUiLanguage, t } from "./i18n.ts";
import { readUiLanguage } from "./ui-language-settings.ts";
import { persistManagedConfiguration, recoverPendingConfigurationTransaction } from "./configuration-persistence.ts";
import { resetClaudeCodeMetadataSession } from "./claude-code-compat.ts";
import { resetCodexMetadataSession } from "./codex-compat.ts";
import { readModelsConfigSnapshot } from "./models-config-manager.ts";
import { buildModelsConfigModelCompat } from "./models-config-sync.ts";
import {
	findAnthropicThinkingNormalizationTargets,
	findProvidersNeedingBaseUrlNormalization,
	findProvidersNeedingClientHeaderConvergence,
	normalizeAnthropicThinkingInDocument,
	normalizeProviderBaseUrlsInDocument,
} from "./state-document.ts";
import { closeLocalProxyServer } from "./local-proxy-service.ts";
import { buildModelRequestHeaders, reconcileProvider, refreshActiveModelTransport, registerAllFromState, registerCatalogFromState } from "./provider-registrar.ts";
import { readCachedState } from "./state-cache.ts";
import { createRequestPipeline } from "./request-pipeline.ts";
import { createEmptyState, readState } from "./state-store.ts";
import { runDashboard } from "./tui/dashboard.ts";

interface StartupSummary {
	startupErrors: string[];
}

export default async function modelManagerExtension(pi: ExtensionAPI): Promise<void> {
	const summary: StartupSummary = { startupErrors: [] };
	setUiLanguage(DEFAULT_UI_LANGUAGE);
	try {
		setUiLanguage(await readUiLanguage());
	} catch (error) {
		summary.startupErrors.push(t("读取语言设置失败，已使用简体中文：{error}", { error: formatUnknownError(error) }));
	}

	let configurationBlocked = false;
	try {
		await recoverPendingConfigurationTransaction();
	} catch (error) {
		configurationBlocked = true;
		summary.startupErrors.push(t("恢复未完成配置事务失败：{error}（为避免读取半完成配置，本次暂不注册模型）", { error: formatUnknownError(error) }));
	}
	if (!configurationBlocked) {
		try {
			const stateForStartup = await readState().catch((error) => {
				summary.startupErrors.push(t("读取 models.yml/models.json/state.json 失败：{error}（本次启动仅使用内存空配置，不覆盖原文件）", { error: formatUnknownError(error) }));
				return createEmptyState();
			});
			for (const warning of await registerCatalogFromState(pi, stateForStartup)) {
				summary.startupErrors.push(t("注册模型目录失败：{warning}", { warning }));
			}
		} catch (error) {
			summary.startupErrors.push(t("读取/注册模型配置失败：{error}", { error: formatUnknownError(error) }));
		}
	}

	// ---- 2. session_start 激活 transport 并汇报 ----
	let notified = false;
	const requestPipeline = createRequestPipeline();
	pi.on("session_start", async (event, ctx) => {
		resetClaudeCodeMetadataSession();
		resetCodexMetadataSession();
		const transportErrors: string[] = [];
		let migratedBaseUrlProviderIds: string[] = [];
		let alignedThinkingModelIds: string[] = [];
		try {
			if (configurationBlocked) {
				await recoverPendingConfigurationTransaction();
				configurationBlocked = false;
			}
			const currentState = await readState();
			for (const warning of await registerAllFromState(pi, currentState, ctx)) {
				transportErrors.push(t("激活模型接入失败：{warning}", { warning }));
			}
			const staleBaseUrlProviderIds = findProvidersNeedingBaseUrlNormalization(currentState);
			if (staleBaseUrlProviderIds.length > 0) {
				await persistManagedConfiguration(ctx, (latest) => ({
					document: normalizeProviderBaseUrlsInDocument(latest, staleBaseUrlProviderIds),
					changedProviderIds: [...staleBaseUrlProviderIds],
					removedProviderIds: [],
				}));
				migratedBaseUrlProviderIds = staleBaseUrlProviderIds;
			}
			// [喵喵喵]: Claude 4.7+ 只接受 adaptive thinking。旧配置的 Anthropic 模型没有
			// thinking.mode（或留着无效的 forceAdaptiveThinking），按能力表补齐并写回 models.yml。
			const thinkingTargets = findAnthropicThinkingNormalizationTargets(
				currentState,
				(await readModelsConfigSnapshot()).document,
			);
			if (thinkingTargets.length > 0) {
				const providerIds = thinkingTargets.map((target) => target.providerId);
				await persistManagedConfiguration(ctx, (latest) => ({
					document: normalizeAnthropicThinkingInDocument(latest, providerIds),
					changedProviderIds: providerIds,
					removedProviderIds: [],
				}));
				alignedThinkingModelIds = thinkingTargets.flatMap((target) =>
					target.modelIds.map((modelId) => `${target.providerId}/${modelId}`));
			}
			// [喵喵喵]: models.yml 里冻结的 model.headers 会整体覆盖 registerProvider 注册的
			// 请求头，compat 同理。profile 头或 codex 会话标识方案升级后必须回写，否则线上
			// 一直发 yaml 里的旧客户端指纹。
			const headerTargets = findProvidersNeedingClientHeaderConvergence(
				currentState,
				(await readModelsConfigSnapshot()).document,
				(provider, model) => ({
					headers: buildModelRequestHeaders(
						provider,
						model,
						currentState.requestHeaderProfiles,
						currentState.clientHeaderCaptures,
					),
					compat: buildModelsConfigModelCompat(provider, model),
				}),
			);
			if (headerTargets.length > 0) {
				const providerIds = headerTargets.map((target) => target.providerId);
				await persistManagedConfiguration(ctx, (latest) => ({
					document: latest,
					changedProviderIds: providerIds,
					removedProviderIds: [],
				}));
				// 启动时的 header 收敛发生在初次注册之后；写回 models.yml 后必须重新注册，
				// 否则当前会话仍沿用旧请求头，直到用户手动重新保存/新增接入。
				const refreshedState = await readState();
				const warnings = await registerAllFromState(pi, refreshedState, ctx);
				for (const warning of warnings) {
					transportErrors.push(t("激活模型接入失败：{warning}", { warning }));
				}
			}
			const activeModel = ctx.model;
			if (activeModel && currentState.providers[activeModel.provider]?.managed) {
				const changedHeaders = currentState.providers[activeModel.provider]?.clientHeaderProfile === "opencode"
					|| headerTargets.some((target) => target.providerId === activeModel.provider);
				await refreshActiveModelTransport(pi, activeModel, ctx.modelRegistry, changedHeaders);
			}
		} catch (error) {
			configurationBlocked = true;
			transportErrors.push(t("恢复、读取或激活模型配置失败：{error}", { error: formatUnknownError(error) }));
		}

		if (event.reason === "startup" && !notified) {
			notified = true;
			for (const error of summary.startupErrors) {
				ctx.ui.notify(`[omp-model-manager] ${error}`, "error");
			}
		}
		for (const error of transportErrors) {
			ctx.ui.notify(`[omp-model-manager] ${error}`, "error");
		}
		if (alignedThinkingModelIds.length > 0) {
			ctx.ui.notify(
				t("[omp-model-manager] 已把 {count} 个模型的 thinking 协议对齐到上游要求（{modelIds}）", {
					count: alignedThinkingModelIds.length,
					modelIds: joinLocalizedList(alignedThinkingModelIds),
				}),
				"info",
			);
		}
		if (migratedBaseUrlProviderIds.length > 0) {
			ctx.ui.notify(
				t("[omp-model-manager] 已补全 {count} 个接入的请求地址（{providerIds}），现在配置文件存的就是实际请求根地址", {
					count: migratedBaseUrlProviderIds.length,
					providerIds: joinLocalizedList(migratedBaseUrlProviderIds),
				}),
				"info",
			);
		}
	});

	// OMP 在同一进程中新建、切换和分支时不一定重新触发 session_start。
	const refreshOpenCodeSession = async (_event: unknown, ctx: ExtensionContext) => {
		const state = await readCachedState();
		for (const [id, provider] of Object.entries(state.providers)) {
			if (!provider.managed || provider.clientHeaderProfile !== "opencode") continue;
			await reconcileProvider(pi, id, provider, state.requestHeaderProfiles, state.clientHeaderCaptures, ctx);
			const active = ctx.model;
			if (active?.provider === id) await refreshActiveModelTransport(pi, active, ctx.modelRegistry, true);
		}
	};
	pi.on("session_switch", refreshOpenCodeSession);
	pi.on("session_branch", refreshOpenCodeSession);
	pi.on("before_provider_request", async (event, ctx) => requestPipeline.transform(event.payload, ctx));
	pi.on("session_shutdown", async () => {
		await closeLocalProxyServer();
	});

	// ---- 3. 命令注册：/model-manager (主命令), /omp-model-manager, /omm ----
	const commandHandler = async (_args: string, ctx: any) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(t("/model-manager 需要 TUI 交互模式"), "error");
			return;
		}
		await runDashboard(pi, ctx);
	};

	pi.registerCommand("model-manager", {
		description: t("模型接入与请求配置"),
		handler: commandHandler,
	});

	pi.registerCommand("omp-model-manager", {
		description: t("模型接入与请求配置"),
		handler: commandHandler,
	});

	pi.registerCommand("omm", {
		description: t("模型接入与请求配置 (快捷别名)"),
		handler: commandHandler,
	});
}
