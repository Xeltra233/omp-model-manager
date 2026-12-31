import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { isImageCountBudget } from "../common.ts";
import { t } from "../i18n.ts";

export function formatImageLimit(limit: number | "off" | undefined): string {
	if (limit === undefined) return t("跟随 OMP");
	return limit === "off" ? t("不限制张数") : t("{count} 张", { count: limit });
}

export async function promptImageCount(ctx: ExtensionCommandContext, current?: number): Promise<number | undefined> {
	const input = await ctx.ui.input(t("每次请求的图片上限"), current?.toString());
	if (input === undefined) return undefined;
	const value = input.trim();
	const count = Number(value);
	if (!/^\d+$/.test(value) || !isImageCountBudget(count)) {
		ctx.ui.notify(t("图片上限必须是正整数"), "warning");
		return undefined;
	}
	return count;
}
