// Custom one-line statusline. Includes cwd, extension statuses, token/context stats, model,
// OpenRouter spend/rates, and thinking level.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatUsd(amount: number): string {
	return `$${amount.toFixed(amount < 1 ? 4 : 2)}`;
}

function formatRate(rate: number): string {
	return Number.isInteger(rate) ? rate.toFixed(0) : rate.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function formatOpenRouterPricing(
	model: NonNullable<ExtensionContext["model"]>,
	spend: number,
	theme: any,
): string {
	const tierLabel = model.cost.tiers?.length ? "base " : "";
	const rates = `${tierLabel}↑$${formatRate(model.cost.input)} ↓$${formatRate(model.cost.output)}/M`;
	return `${theme.fg("accent", `OR ~${formatUsd(spend)}`)}${theme.fg("muted", ` · ${rates}`)}`;
}

type FooterColor = "dim" | "muted" | "mdCode" | "success" | "warning" | "error";

function thinkingColor(level: string): FooterColor {
	if (level === "minimal") return "muted";
	if (level === "low") return "mdCode";
	if (level === "medium") return "success";
	if (level === "high") return "warning";
	if (level === "xhigh") return "error";
	return "dim";
}

function usageColor(percent: number | undefined | null): FooterColor {
	if (percent === undefined || percent === null || !Number.isFinite(percent)) return "dim";
	const clamped = Math.max(0, Math.min(100, percent));
	if (clamped < 25) return "mdCode";
	if (clamped < 50) return "success";
	if (clamped < 75) return "warning";
	return "error";
}

const NONO_PROFILE_ENV_KEYS = ["NONO_PROFILE", "NONO_PROFILE_NAME", "NONO_PROFILE_ID"];

function getNonoProfileName(): string | undefined {
	for (const key of NONO_PROFILE_ENV_KEYS) {
		const value = process.env[key]?.trim();
		if (value) return value.split(/[\\/]/).pop()?.replace(/\.json$/i, "");
	}
	return undefined;
}

function formatExtensionStatus(rawText: unknown): string {
	const text = String(rawText).replace(/[\r\n\t]+/g, " ").trim();
	if (text === "nono sandbox") {
		const profile = getNonoProfileName();
		return profile ? `nono (${profile})` : text;
	}
	return text;
}

function extensionStatusText(footerData: any): string | undefined {
	const statuses = footerData.getExtensionStatuses?.();
	if (!statuses?.size) return undefined;
	return Array.from(statuses.entries())
		.sort(([a], [b]) => String(a).localeCompare(String(b)))
		.map(([, text]) => formatExtensionStatus(text))
		.filter(Boolean)
		.join(" ");
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;
	const isUnderHome = cwd === home || cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`);
	return isUnderHome ? `~${cwd.slice(home.length)}` : cwd;
}

function renderOneLineFooter(pi: ExtensionAPI, ctx: ExtensionContext, footerData: any, width: number): string[] {
	const theme = ctx.ui.theme;
	const model = ctx.model;
	const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let openRouterSpend = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			const usage: any = entry.message.usage || {};
			total.input += usage.input ?? 0;
			total.output += usage.output ?? 0;
			total.cacheRead += usage.cacheRead ?? 0;
			total.cacheWrite += usage.cacheWrite ?? 0;

			// shortcut: Attribute only primary assistant usage because nested tool
			// usage has no provider id. Include it once Pi exposes that attribution.
			if (entry.message.provider === "openrouter") {
				openRouterSpend += usage.cost?.total ?? 0;
			}
		}
	}

	const cwdPart = theme.fg("mdCode", formatCwd(ctx.sessionManager.getCwd()));
	const branch = footerData.getGitBranch?.();
	const branchPart = branch ? ` ${theme.fg("success", `(${branch})`)}` : "";
	const sessionName = ctx.sessionManager.getSessionName?.();
	const sessionPart = sessionName ? ` ${theme.fg("dim", `• ${sessionName}`)}` : "";
	const statusText = extensionStatusText(footerData);

	const dimStat = (text: string) => theme.fg("dim", text);
	const statsParts: string[] = [];
	if (total.input) statsParts.push(dimStat(`↑${formatTokens(total.input)}`));
	if (total.output) statsParts.push(dimStat(`↓${formatTokens(total.output)}`));
	if (total.cacheWrite) statsParts.push(dimStat(`W${formatTokens(total.cacheWrite)}`));

	const contextUsage = ctx.getContextUsage();
	const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
	const contextPercent = contextUsage?.percent;
	const contextDisplay = typeof contextPercent === "number"
		? `${contextPercent.toFixed(1)}%/${formatTokens(contextWindow)}`
		: `?/${formatTokens(contextWindow)}`;
	statsParts.push(`${theme.fg(usageColor(contextUsage?.percent), contextDisplay)} ${dimStat("(auto)")}`);


	let modelPart = theme.fg("dim", model?.id || "no-model");
	if (model?.reasoning) {
		const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : "off";
		modelPart +=
			thinkingLevel === "off"
				? `${theme.fg("dim", " • ")}${theme.fg(thinkingColor(thinkingLevel), "thinking off")}`
				: `${theme.fg("dim", " • ")}${theme.fg(thinkingColor(thinkingLevel), thinkingLevel)}`;
	}

	const left = `${cwdPart}${branchPart}${sessionPart}${theme.fg("dim", " • ")}${statsParts.join(theme.fg("dim", " "))}`;
	let right = modelPart;
	if (footerData.getAvailableProviderCount?.() > 1 && model) {
		right = `${theme.fg("dim", `(${model.provider}) `)}${modelPart}`;
	}
	if (model?.provider === "openrouter") {
		right = `${formatOpenRouterPricing(model, openRouterSpend, theme)}${theme.fg("dim", " • ")}${right}`;
	}
	if (statusText) {
		right = `${right}${theme.fg("dim", " • ")}${statusText}`;
	}

	if (width <= 0) return [""];
	const minPadding = Math.min(2, width);
	const truncatedRight = truncateToWidth(right, Math.max(0, width - minPadding), "…");
	const rightWidth = visibleWidth(truncatedRight);
	const availableLeft = Math.max(0, width - rightWidth - minPadding);
	const truncatedLeft = truncateToWidth(left, availableLeft, "…");
	const padding = Math.max(0, width - visibleWidth(truncatedLeft) - rightWidth);
	return [`${truncatedLeft}${" ".repeat(padding)}${truncatedRight}`];
}

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): void {
	ctx.ui.setStatus("statusline", undefined);
	ctx.ui.setFooter((tui, _theme, footerData) => {
		const unsubscribeBranch = footerData.onBranchChange?.(() => tui.requestRender());
		return {
			dispose() {
				unsubscribeBranch?.();
			},
			invalidate() {},
			render(width: number): string[] {
				return renderOneLineFooter(pi, ctx, footerData, width);
			},
		};
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => installFooter(pi, ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		ctx.ui.setStatus("statusline", undefined);
		ctx.ui.setFooter(undefined);
	});

}
