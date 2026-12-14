import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type OrchestratorProfileName = "auto" | "research" | "build" | "review";
export type OrchestratorMode = "off" | OrchestratorProfileName;

export interface OrchestratorPreset {
	name: OrchestratorProfileName;
	label: string;
	defaultAgent: string;
	prompt: string;
}

export const ORCHESTRATOR_MODES: readonly OrchestratorMode[] = ["off", "auto", "research", "build", "review"];

export const ORCHESTRATOR_PRESETS: Record<OrchestratorProfileName, OrchestratorPreset> = {
	auto: {
		name: "auto",
		label: "Balanced coordinator (research, worker, review)",
		defaultAgent: "general",
		prompt: [
			"Orchestrator mode (auto) is active. Coordinate non-trivial work cleanly:",
			"1. Track multi-step work with `update_steps`.",
			"2. Delegate independent research (`research`), implementation (`worker` on disjoint files), or verification (`review`) via `subagent`.",
			"3. Do not poll subagents; background runs wake you when finished.",
			"4. Synthesize findings, run final checks yourself, and report verified outcomes.",
		].join("\n"),
	},
	research: {
		name: "research",
		label: "Parallel read-only investigation",
		defaultAgent: "research",
		prompt: [
			"Orchestrator mode (research) is active. Focus on fast read-only investigation:",
			"1. Track multi-area lookups with `update_steps` if helpful.",
			"2. Fan out independent read-only `research` subagents via `subagent` without editing files.",
			"3. Do not poll subagents; wait for completion wakeups and synthesize verified file paths, line numbers, and facts.",
		].join("\n"),
	},
	build: {
		name: "build",
		label: "Parallel implementation workers",
		defaultAgent: "worker",
		prompt: [
			"Orchestrator mode (build) is active. Coordinate parallel implementation cleanly:",
			"1. Plan clear milestones with `update_steps`.",
			"2. Delegate independent edits to `worker` subagents with strictly disjoint file scopes via `subagent`.",
			"3. Do not poll subagents; wait for wakeups, then run final integration and project checks yourself.",
		].join("\n"),
	},
	review: {
		name: "review",
		label: "Multi-angle blocker review",
		defaultAgent: "review",
		prompt: [
			"Orchestrator mode (review) is active. Coordinate read-only verification:",
			"1. Fan out independent `review` subagents via `subagent` across modules or risk angles without modifying files.",
			"2. Do not poll subagents; wait for wakeups and report concrete correctness blockers with exact files/lines, or `no blockers`.",
		].join("\n"),
	},
};

export function parseOrchestratorArg(arg: string): OrchestratorMode | null {
	const normalized = arg.trim().toLowerCase();
	if (!normalized) return null;
	if (normalized === "on") return "auto";
	if (normalized === "off") return "off";
	if (normalized in ORCHESTRATOR_PRESETS) return normalized as OrchestratorProfileName;
	return null;
}

export function getOrchestratorPreset(mode: OrchestratorMode): OrchestratorPreset | undefined {
	if (mode === "off") return undefined;
	return ORCHESTRATOR_PRESETS[mode];
}

export interface AgentProfile {
	name: string;
	description: string;
	tools: string[];
	model?: string;
	thinking?: string;
	noExtensions?: boolean;
	systemPrompt: string;
}

export interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export interface SubagentJsonResult {
	text: string;
	error?: string;
	provider?: string;
	model?: string;
	turns: number;
	usage: SubagentUsage;
}

export type SubagentStatus = "running" | "done" | "failed" | "cancelled";

export interface SubagentJobRecord {
	id: string;
	profile: string;
	description: string;
	cwd: string;
	status: SubagentStatus;
	startedAt: string;
	finishedAt?: string;
	turns?: number;
	model?: string;
	output?: string;
	error?: string;
}

const DEFAULT_PROFILES: Record<string, AgentProfile> = {
	research: {
		name: "research",
		description: "Fast read-only research returning verified file paths and facts.",
		tools: ["read", "grep", "find", "ls"],
		model: "openai-codex/gpt-6.2-sol",
		thinking: "medium",
		noExtensions: true,
		systemPrompt: "Investigate only the delegated scope without editing files. Cite exact paths and line numbers.",
	},
	worker: {
		name: "worker",
		description: "Focused implementation worker for code edits and checks.",
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		model: "openai-codex/gpt-6.2-sol",
		thinking: "high",
		systemPrompt: "Implement the delegated change cleanly, run relevant checks, and report edits and outcomes.",
	},
	review: {
		name: "review",
		description: "Read-only correctness blocker review.",
		tools: ["read", "grep", "find", "ls"],
		model: "openai-codex/gpt-6.2-sol",
		thinking: "medium",
		noExtensions: true,
		systemPrompt: "Review only the delegated scope. Report correctness blockers with exact files/lines, or 'no blockers'.",
	},
	general: {
		name: "general",
		description: "General delegated task with full tools.",
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		model: "openai-codex/gpt-6.2-sol",
		thinking: "medium",
		systemPrompt: "Complete the delegated task concisely and verify your changes.",
	},
};

export function parseProfile(raw: string, name: string): AgentProfile {
	let frontmatter = "";
	let body = raw;
	const fm = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
	if (fm) {
		frontmatter = fm[1];
		body = fm[2];
	} else if (raw.includes("\n\n")) {
		const sep = raw.indexOf("\n\n");
		frontmatter = raw.slice(0, sep);
		body = raw.slice(sep + 2);
	}

	let description = `Subagent profile ${name}`;
	let tools = ["read", "bash", "edit", "write", "grep", "find", "ls"];
	let model: string | undefined;
	let thinking: string | undefined;
	let noExtensions = false;

	for (const line of frontmatter.split("\n")) {
		const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
		if (!m) continue;
		const key = m[1].trim();
		const val = m[2].trim();
		if (key === "description") description = val;
		else if (key === "tools") tools = val.split(",").map((t) => t.trim()).filter(Boolean);
		else if (key === "model") model = val;
		else if (key === "thinking") thinking = val;
		else if (key === "no_extensions") noExtensions = val === "true";
	}

	return {
		name,
		description,
		tools,
		model,
		thinking,
		noExtensions,
		systemPrompt: body.trim(),
	};
}

export function discoverProfiles(
	cwd: string,
	agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"),
): Map<string, AgentProfile> {
	const map = new Map<string, AgentProfile>(Object.entries(DEFAULT_PROFILES));
	for (const dir of [join(agentDir, "subagents"), join(cwd, ".pi/subagents")]) {
		if (!existsSync(dir)) continue;
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".md")) continue;
			const name = basename(file, ".md");
			try {
				const raw = readFileSync(join(dir, file), "utf8");
				map.set(name, parseProfile(raw, name));
			} catch {
				// ignore unreadable profile
			}
		}
	}
	return map;
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	if (process.env.PI_BIN) return { command: process.env.PI_BIN, args };
	const currentScript = process.argv[1];
	const isBunVirtual =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtual && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

export function buildSubagentArgs(
	profile: AgentProfile,
	opts: { prompt: string; model?: string; thinking?: string; tools?: string },
): string[] {
	const args = ["--mode", "json", "-p", "--no-session", "--no-mcp"];
	const tools = opts.tools ? opts.tools.split(",").map((t) => t.trim()).filter(Boolean) : profile.tools;
	if (tools.length > 0) args.push("--tools", tools.join(","));
	const model = opts.model || profile.model;
	if (model) args.push("--model", model);
	const thinking = opts.thinking || profile.thinking;
	if (thinking) args.push("--thinking", thinking);
	if (profile.noExtensions) args.push("--no-extensions");
	if (profile.systemPrompt) args.push("--append-system-prompt", profile.systemPrompt);
	args.push(opts.prompt);
	return args;
}

export function extractJsonResult(stdout: string): SubagentJsonResult {
	const usage: SubagentUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let text = "";
	let error: string | undefined;
	let provider: string | undefined;
	let model: string | undefined;
	let turns = 0;

	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let ev: any;
		try {
			ev = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (ev.type !== "message_end" || ev.message?.role !== "assistant") continue;
		const msg = ev.message;
		turns++;
		if (msg.provider) provider = msg.provider;
		if (msg.model) model = msg.model;
		if (msg.usage) {
			usage.input += msg.usage.input ?? 0;
			usage.output += msg.usage.output ?? 0;
			usage.cacheRead += msg.usage.cacheRead ?? 0;
			usage.cacheWrite += msg.usage.cacheWrite ?? 0;
			usage.totalTokens += msg.usage.totalTokens ?? 0;
			if (msg.usage.cost) {
				usage.cost.input += msg.usage.cost.input ?? 0;
				usage.cost.output += msg.usage.cost.output ?? 0;
				usage.cost.cacheRead += msg.usage.cost.cacheRead ?? 0;
				usage.cost.cacheWrite += msg.usage.cost.cacheWrite ?? 0;
				usage.cost.total += msg.usage.cost.total ?? 0;
			}
		}
		if (Array.isArray(msg.content)) {
			const parts = msg.content
				.filter((p: any) => p.type === "text" && typeof p.text === "string")
				.map((p: any) => p.text)
				.join("\n")
				.trim();
			if (parts) text = parts;
		}
		if (msg.stopReason === "error" && msg.errorMessage) {
			error = msg.errorMessage;
		}
	}

	return { text, error, provider, model, turns, usage };
}

export function getSubagentJobsDir(agentDir?: string): string {
	const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	return join(base, "jobs");
}

export function writeSubagentRecord(jobsDir: string, record: SubagentJobRecord): void {
	mkdirSync(jobsDir, { recursive: true });
	const target = join(jobsDir, `subagent-${record.id}.json`);
	const tmp = `${target}.tmp`;
	writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
	renameSync(tmp, target);
}

export function readSubagentRecord(jobsDir: string, id: string): SubagentJobRecord | undefined {
	try {
		return JSON.parse(readFileSync(join(jobsDir, `subagent-${id}.json`), "utf8")) as SubagentJobRecord;
	} catch {
		return undefined;
	}
}

export function readSubagentRecords(jobsDir: string, limit = 25): SubagentJobRecord[] {
	try {
		const files = readdirSync(jobsDir).filter((f) => f.startsWith("subagent-") && f.endsWith(".json"));
		const records: SubagentJobRecord[] = [];
		for (const f of files) {
			try {
				records.push(JSON.parse(readFileSync(join(jobsDir, f), "utf8")) as SubagentJobRecord);
			} catch {
				// ignore malformed file
			}
		}
		records.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
		return records.slice(0, limit);
	} catch {
		return [];
	}
}
