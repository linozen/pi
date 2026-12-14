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

const VALID_STATUSES = new Set<StepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);
const STATUS_SYMBOL: Record<StepStatus, string> = {
	done: "✓",
	in_progress: "▶",
	pending: "○",
	skipped: "⊘",
	failed: "✕",
};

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

export function formatWidgetSummary(steps: StepItem[], jobs: BgJobRecord[]): {
	title: string;
	lines: Array<{ kind: StepStatus | "job"; text: string }>;
} | null {
	const activeJobs = jobs.filter((j) => j.status === "running");
	if (steps.length === 0 && activeJobs.length === 0) return null;

	const lines: Array<{ kind: StepStatus | "job"; text: string }> = [];
	const parts: string[] = [];
	if (steps.length > 0) {
		const done = steps.filter((s) => s.status === "done").length;
		parts.push(`Steps ${done}/${steps.length}`);
		for (const s of steps) {
			lines.push({ kind: s.status, text: `${STATUS_SYMBOL[s.status]} ${s.title}` });
		}
	}
	if (activeJobs.length > 0) {
		parts.push(`${activeJobs.length} bg running`);
		for (const j of activeJobs) {
			lines.push({ kind: "job", text: `⚙ [${j.id}] ${j.label}` });
		}
	}
	return { title: parts.join(" · "), lines };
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
