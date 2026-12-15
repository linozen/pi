import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface StepItem {
	title: string;
	status: StepStatus;
}

export type BgJobStatus = "running" | "done" | "failed" | "killed";

export interface BgJobRecord {
	id: string;
	label: string;
	command: string;
	cwd: string;
	pid?: number;
	status: BgJobStatus;
	exitCode?: number | null;
	startedAt: string;
	finishedAt?: string;
	logPath: string;
}

export interface ActiveSubagentItem {
	id: string;
	profile: string;
	description: string;
}

export interface WidgetItem {
	kind: StepStatus | "job" | "subagent";
	symbol: string;
	title: string;
	meta?: string;
	text: string;
}

export interface WidgetSummary {
	title: string;
	collapsedLine: string;
	lines: WidgetItem[];
}

export interface WidgetTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
	strikethrough(text: string): string;
}

export type TruncateFn = (text: string, width: number, ellipsis?: string) => string;

const VALID_STATUSES = new Set<StepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);
const STATUS_SYMBOL: Record<StepStatus, string> = {
	done: "✓",
	in_progress: "▶",
	pending: "○",
	skipped: "⊘",
	failed: "✕",
};

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

function visibleLength(text: string): number {
	return text.replace(ANSI_ESCAPE_RE, "").length;
}

export function clipToWidth(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleLength(text) <= width) return text;
	if (width <= ellipsis.length) return ellipsis.slice(0, width);

	const limit = width - ellipsis.length;
	let out = "";
	let vis = 0;
	let i = 0;
	let sawAnsi = false;
	while (i < text.length && vis < limit) {
		if (text[i] === "\x1b" && text[i + 1] === "[") {
			const end = text.indexOf("m", i + 2);
			if (end !== -1) {
				out += text.slice(i, end + 1);
				sawAnsi = true;
				i = end + 1;
				continue;
			}
		}
		out += text[i];
		vis++;
		i++;
	}
	return `${out}${ellipsis}${sawAnsi ? "\x1b[0m" : ""}`;
}

export function parseSubagentsPayload(payload: unknown): ActiveSubagentItem[] {
	if (!Array.isArray(payload)) return [];
	const out: ActiveSubagentItem[] = [];
	for (const item of payload) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.id === "string" && typeof rec.profile === "string" && typeof rec.description === "string") {
			const id = rec.id.trim();
			const profile = rec.profile.trim();
			const description = rec.description.trim();
			if (id && profile && description) {
				out.push({ id, profile, description });
			}
		}
	}
	return out;
}

export function normalizeSteps(
	items: Array<{ title: string; status?: StepStatus }>,
): StepItem[] {
	const out: StepItem[] = [];
	for (const raw of items) {
		const title = raw.title.trim();
		if (!title) continue;
		const status: StepStatus = raw.status && VALID_STATUSES.has(raw.status) ? raw.status : "pending";
		out.push({ title, status });
	}
	return out;
}

export function formatStepsText(steps: StepItem[]): string {
	if (steps.length === 0) return "No steps.";
	const done = steps.filter((s) => s.status === "done").length;
	const lines = [`Steps (${done}/${steps.length} done):`];
	for (const s of steps) {
		lines.push(`${STATUS_SYMBOL[s.status]} ${s.title}`);
	}
	return lines.join("\n");
}

export function formatWidgetSummary(
	steps: StepItem[],
	jobs: BgJobRecord[],
	subagents: ActiveSubagentItem[] = [],
): WidgetSummary | null {
	const activeJobs = jobs.filter((j) => j.status === "running");
	if (steps.length === 0 && activeJobs.length === 0 && subagents.length === 0) return null;

	const lines: WidgetItem[] = [];
	const parts: string[] = [];

	if (steps.length > 0) {
		const done = steps.filter((s) => s.status === "done").length;
		parts.push(`Tasks ${done}/${steps.length}`);
		for (const s of steps) {
			const symbol = STATUS_SYMBOL[s.status];
			lines.push({ kind: s.status, symbol, title: s.title, text: `${symbol} ${s.title}` });
		}
	}

	if (activeJobs.length > 0) {
		parts.push(`${activeJobs.length} bg`);
		for (const j of activeJobs) {
			lines.push({
				kind: "job",
				symbol: "⚙",
				title: j.label,
				meta: `[${j.id}]`,
				text: `⚙ [${j.id}] ${j.label}`,
			});
		}
	}

	if (subagents.length > 0) {
		parts.push(`${subagents.length} agent${subagents.length > 1 ? "s" : ""}`);
		for (const a of subagents) {
			lines.push({
				kind: "subagent",
				symbol: "◈",
				title: a.description,
				meta: `(${a.profile} · ${a.id})`,
				text: `◈ (${a.profile}) ${a.description}`,
			});
		}
	}

	const title = parts.join(" · ");

	const firstInProgress = steps.find((s) => s.status === "in_progress");
	const firstPending = steps.find((s) => s.status === "pending");
	const allStepsFinished =
		steps.length > 0 &&
		steps.every((s) => s.status === "done" || s.status === "skipped") &&
		activeJobs.length === 0 &&
		subagents.length === 0;

	let highlight = "";
	if (firstInProgress) {
		highlight = `▶ ${firstInProgress.title}`;
	} else if (subagents.length > 0) {
		highlight = `◈ ${subagents[0].profile}: ${subagents[0].description}`;
	} else if (activeJobs.length > 0) {
		highlight = `⚙ ${activeJobs[0].label}`;
	} else if (firstPending) {
		highlight = `○ ${firstPending.title}`;
	} else if (allStepsFinished) {
		highlight = "all done";
	}

	const collapsedLine = `▸ ${title}${highlight ? ` · ${highlight}` : ""}`;
	return { title, collapsedLine, lines };
}

export function renderWidgetLines(
	summary: WidgetSummary,
	theme: WidgetTheme,
	width: number,
	collapsed: boolean,
	truncate: TruncateFn = clipToWidth,
): string[] {
	if (width <= 0) return [];
	if (collapsed) {
		const line = `  ${theme.fg("muted", summary.collapsedLine)}${theme.fg("dim", "  Ctrl+Shift+T")}`;
		return [truncate(line, width, "…")];
	}

	const out: string[] = [
		truncate(`  ${theme.fg("muted", theme.bold(`▾ ${summary.title}`))}${theme.fg("dim", "  Ctrl+Shift+T")}`, width, "…"),
	];

	for (const item of summary.lines) {
		let row: string;
		if (item.kind === "done") {
			row = `${theme.fg("success", item.symbol)} ${theme.fg("muted", theme.strikethrough(item.title))}`;
		} else if (item.kind === "in_progress") {
			row = `${theme.fg("accent", item.symbol)} ${theme.fg("text", theme.bold(item.title))}`;
		} else if (item.kind === "pending") {
			row = `${theme.fg("muted", item.symbol)} ${theme.fg("text", item.title)}`;
		} else if (item.kind === "skipped") {
			row = `${theme.fg("muted", item.symbol)} ${theme.fg("dim", theme.strikethrough(item.title))}`;
		} else if (item.kind === "failed") {
			row = `${theme.fg("error", item.symbol)} ${theme.fg("error", item.title)}`;
		} else if (item.kind === "job") {
			row = `${theme.fg("warning", item.symbol)} ${theme.fg("text", item.title)}${item.meta ? theme.fg("muted", ` ${item.meta}`) : ""}`;
		} else {
			row = `${theme.fg("mdCode", item.symbol)} ${theme.fg("text", item.title)}${item.meta ? theme.fg("muted", ` ${item.meta}`) : ""}`;
		}
		out.push(truncate(`  ${row}`, width, "…"));
	}

	return out;
}

export const STEPS_ENTRY_TYPE = "steps:state";
export const WIDGET_ID = "steps";

export interface TasksUiHost {
	appendEntry(customType: string, data: unknown): void;
}

export interface TasksSessionContext {
	hasUI: boolean;
	sessionManager: {
		getBranch(): Array<{ type?: string; customType?: string; data?: unknown }>;
	};
	ui: {
		setWidget(
			id: string,
			factory: ((tui: unknown, theme: WidgetTheme) => { invalidate(): void; render(width: number): string[] }) | undefined,
			options?: { placement?: "aboveEditor" | "belowEditor" },
		): void;
		notify(message: string, level?: "info" | "warning" | "error"): void;
	};
}

export function createTasksController(deps: {
	pi: TasksUiHost;
	listJobs: () => BgJobRecord[];
	truncate?: TruncateFn;
}) {
	let steps: StepItem[] = [];
	let collapsed = false;
	let activeSubagents: ActiveSubagentItem[] = [];
	let latestCtx: TasksSessionContext | undefined;

	function refreshUI(ctx: TasksSessionContext | undefined = latestCtx): void {
		if (!ctx?.hasUI) return;
		const summary = formatWidgetSummary(steps, deps.listJobs(), activeSubagents);
		if (!summary) {
			ctx.ui.setWidget(WIDGET_ID, undefined, { placement: "belowEditor" });
			return;
		}
		ctx.ui.setWidget(
			WIDGET_ID,
			(_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					return renderWidgetLines(summary, theme, width, collapsed, deps.truncate ?? clipToWidth);
				},
			}),
			{ placement: "belowEditor" },
		);
	}

	function setCtx(ctx: TasksSessionContext): void {
		latestCtx = ctx;
	}

	function restoreFromSession(ctx: TasksSessionContext): void {
		latestCtx = ctx;
		let restored: StepItem[] = [];
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STEPS_ENTRY_TYPE && entry.data) {
				const data = entry.data as { steps?: Array<{ title: string; status?: StepStatus }> };
				if (Array.isArray(data.steps)) restored = normalizeSteps(data.steps);
			}
		}
		steps = restored;
		refreshUI(ctx);
	}

	function setSubagents(payload: unknown): void {
		activeSubagents = parseSubagentsPayload(payload);
		refreshUI();
	}

	function setSteps(rawSteps: Array<{ title: string; status?: StepStatus }>, ctx: TasksSessionContext) {
		latestCtx = ctx;
		steps = normalizeSteps(rawSteps);
		deps.pi.appendEntry(STEPS_ENTRY_TYPE, { steps });
		refreshUI(ctx);
		return {
			content: [{ type: "text" as const, text: formatStepsText(steps) }],
			details: { steps },
		};
	}

	function toggle(ctx: TasksSessionContext): boolean {
		latestCtx = ctx;
		collapsed = !collapsed;
		refreshUI(ctx);
		return collapsed;
	}

	function clearSteps(ctx: TasksSessionContext): void {
		latestCtx = ctx;
		steps = [];
		deps.pi.appendEntry(STEPS_ENTRY_TYPE, { steps });
		refreshUI(ctx);
		ctx.ui.notify("Cleared steps.", "info");
	}

	function handleStepsCommand(args: string, ctx: TasksSessionContext): void {
		latestCtx = ctx;
		const arg = args.trim().toLowerCase();
		if (arg === "toggle") {
			toggle(ctx);
			return;
		}
		if (arg === "clear") {
			clearSteps(ctx);
			return;
		}
		refreshUI(ctx);
		const jobs = deps.listJobs().slice(0, 8);
		const sections = [
			formatStepsText(steps),
			jobs.length === 0
				? "No background jobs."
				: jobs.map((j) => `[${j.id}] ${j.status} · ${j.label}`).join("\n"),
		];
		if (activeSubagents.length > 0) {
			sections.push(
				`Active subagents:\n${activeSubagents.map((a) => `◈ (${a.profile}) [${a.id}] ${a.description}`).join("\n")}`,
			);
		}
		ctx.ui.notify(sections.join("\n\n"), "info");
	}

	return {
		get steps() {
			return steps;
		},
		get collapsed() {
			return collapsed;
		},
		get activeSubagents() {
			return activeSubagents;
		},
		get latestCtx() {
			return latestCtx;
		},
		setCtx,
		refreshUI,
		restoreFromSession,
		setSubagents,
		setSteps,
		toggle,
		clearSteps,
		handleStepsCommand,
	};
}

export function getJobsDir(agentDir?: string): string {
	const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	return join(base, "jobs");
}

export function ensureJobsDir(jobsDir = getJobsDir()): string {
	mkdirSync(jobsDir, { recursive: true });
	return jobsDir;
}

export function writeJobRecord(jobsDir: string, record: BgJobRecord): void {
	mkdirSync(jobsDir, { recursive: true });
	const target = join(jobsDir, `bg-${record.id}.json`);
	const tmp = `${target}.tmp`;
	writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
	renameSync(tmp, target);
}

export function readJobRecord(jobsDir: string, id: string): BgJobRecord | undefined {
	try {
		return JSON.parse(readFileSync(join(jobsDir, `bg-${id}.json`), "utf8")) as BgJobRecord;
	} catch {
		return undefined;
	}
}

export function readJobRecords(jobsDir: string, limit = 25): BgJobRecord[] {
	try {
		const files = readdirSync(jobsDir).filter((f) => f.startsWith("bg-") && f.endsWith(".json"));
		const records: BgJobRecord[] = [];
		for (const f of files) {
			try {
				records.push(JSON.parse(readFileSync(join(jobsDir, f), "utf8")) as BgJobRecord);
			} catch {
				// skip malformed file
			}
		}
		records.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
		return records.slice(0, limit);
	} catch {
		return [];
	}
}

export function readLogTail(logPath: string, maxLines = 40): string {
	try {
		const content = readFileSync(logPath, "utf8");
		const lines = content.split("\n");
		if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines.slice(-Math.max(1, maxLines)).join("\n");
	} catch {
		return "";
	}
}
