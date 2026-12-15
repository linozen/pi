import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	buildSubagentArgs,
	discoverProfiles,
	extractJsonResult,
	getOrchestratorPreset,
	getPiInvocation,
	getSubagentJobsDir,
	ORCHESTRATOR_MODES,
	ORCHESTRATOR_PRESETS,
	parseOrchestratorArg,
	readSubagentRecord,
	readSubagentRecords,
	writeSubagentRecord,
	type OrchestratorMode,
	type SubagentJobRecord,
} from "./core.ts";

const MODE_ENTRY_TYPE = "orchestrator:mode";
const SUBAGENT_TOOLS = ["subagent", "subagent_manage"] as const;
const MAX_OUTPUT_CHARS = 20_000;

interface LiveJob {
	record: SubagentJobRecord;
	proc?: ChildProcess;
	promise: Promise<SubagentJobRecord>;
	cancelled: boolean;
}

function truncateText(text: string): string {
	if (text.length <= MAX_OUTPUT_CHARS) return text;
	return `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n...(truncated ${text.length - MAX_OUTPUT_CHARS} chars)`;
}

export default function orchestratorExtension(pi: ExtensionAPI) {
	const depth = Number(process.env.PI_SUBAGENT_DEPTH || "0");
	let mode: OrchestratorMode = "off";
	let shuttingDown = false;
	let latestCtx: ExtensionContext | undefined;
	const liveJobs = new Map<string, LiveJob>();

	function syncActiveTools(): void {
		const active = pi.getActiveTools();
		const registered = new Set(pi.getAllTools().map((t) => t.name));
		const subSet = new Set<string>(SUBAGENT_TOOLS);

		let next: string[];
		if (mode === "off") {
			next = active.filter((name) => !subSet.has(name));
		} else {
			next = active.slice();
			for (const name of SUBAGENT_TOOLS) {
				if (registered.has(name) && !next.includes(name)) next.push(name);
			}
		}

		const unchanged = next.length === active.length && next.every((name, idx) => name === active[idx]);
		if (!unchanged) {
			pi.setActiveTools(next);
		}
	}

	function updateStatus(ctx: ExtensionContext | undefined = latestCtx): void {
		const runningJobs = Array.from(liveJobs.values()).filter((j) => j.record.status === "running");
		pi.events.emit(
			"tasks:subagents",
			runningJobs.map((j) => ({
				id: j.record.id,
				profile: j.record.profile,
				description: j.record.description,
			})),
		);
		if (!ctx?.hasUI) return;
		const running = runningJobs.length;
		const parts: string[] = [];
		if (mode !== "off") parts.push(`orchestrate:${mode}`);
		if (running > 0) parts.push(`${running} agent${running > 1 ? "s" : ""}`);
		ctx.ui.setStatus("orchestrator", parts.length > 0 ? parts.join(" · ") : undefined);
	}

	function restoreMode(ctx: ExtensionContext): void {
		latestCtx = ctx;
		let restored: OrchestratorMode = "off";
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === MODE_ENTRY_TYPE && entry.data) {
				const data = entry.data as { mode?: string; enabled?: boolean };
				if (typeof data.mode === "string") {
					const parsed = parseOrchestratorArg(data.mode);
					if (parsed) restored = parsed;
				} else if (typeof data.enabled === "boolean") {
					restored = data.enabled ? "auto" : "off";
				}
			}
		}
		mode = restored;
		syncActiveTools();
		updateStatus(ctx);
	}

	for (const ev of ["session_start", "session_switch", "session_tree", "session_fork"] as const) {
		pi.on(ev, (_event, ctx) => restoreMode(ctx));
	}

	pi.on("session_shutdown", () => {
		shuttingDown = true;
		for (const job of liveJobs.values()) {
			if (job.proc && job.record.status === "running") {
				job.cancelled = true;
				job.proc.kill("SIGTERM");
			}
		}
	});

	pi.on("before_agent_start", (event) => {
		syncActiveTools();
		const preset = getOrchestratorPreset(mode);
		if (preset) {
			event.systemPromptOptions.sections.orchestrator = preset.prompt;
		} else {
			delete event.systemPromptOptions.sections.orchestrator;
		}
	});

	function startSubagent(
		params: {
			agent?: string;
			description: string;
			prompt: string;
			model?: string;
			thinking?: string;
			tools?: string;
			cwd?: string;
			background?: boolean;
		},
		ctx: ExtensionContext,
	): LiveJob {
		if (depth >= 1) {
			throw new Error("Nested subagents are disabled (PI_SUBAGENT_DEPTH >= 1).");
		}
		const profiles = discoverProfiles(ctx.cwd);
		const profileName = params.agent?.trim() || getOrchestratorPreset(mode)?.defaultAgent || "general";
		const profile = profiles.get(profileName);
		if (!profile) {
			throw new Error(`Unknown subagent profile '${profileName}'. Available: ${Array.from(profiles.keys()).join(", ")}`);
		}

		const id = randomBytes(3).toString("hex");
		const cwd = params.cwd || ctx.cwd;
		const jobsDir = getSubagentJobsDir();
		const record: SubagentJobRecord = {
			id,
			profile: profile.name,
			description: params.description,
			cwd,
			status: "running",
			startedAt: new Date().toISOString(),
		};
		writeSubagentRecord(jobsDir, record);

		const args = buildSubagentArgs(profile, {
			prompt: params.prompt,
			model: params.model,
			thinking: params.thinking,
			tools: params.tools,
		});
		const invocation = getPiInvocation(args);

		let proc: ChildProcess;
		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd,
				env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", PI_SUBAGENT_DEPTH: String(depth + 1) },
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			record.status = "failed";
			record.finishedAt = new Date().toISOString();
			record.error = err instanceof Error ? err.message : String(err);
			writeSubagentRecord(jobsDir, record);
			throw err;
		}

		let stdout = "";
		let stderr = "";
		proc.stdout?.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
		proc.stderr?.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });

		const jobState: LiveJob = {
			record,
			proc,
			cancelled: false,
			promise: Promise.resolve(record),
		};

		jobState.promise = new Promise<SubagentJobRecord>((resolve) => {
			proc.on("close", (code, sig) => {
				const parsed = extractJsonResult(stdout);
				record.finishedAt = new Date().toISOString();
				record.turns = parsed.turns;
				record.model = parsed.model ? (parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model) : undefined;

				if (jobState.cancelled || sig) {
					record.status = "cancelled";
					record.output = parsed.text || undefined;
				} else if (code !== 0 || parsed.error) {
					record.status = "failed";
					record.output = parsed.text || undefined;
					record.error = parsed.error || stderr.trim() || `Exited with status ${code}`;
				} else {
					record.status = "done";
					record.output = parsed.text || "(no output)";
				}

				writeSubagentRecord(jobsDir, record);
				updateStatus(latestCtx);

				if (parsed.provider && parsed.model && parsed.usage.totalTokens > 0) {
					pi.appendUsage({
						kind: "subagent",
						provider: parsed.provider,
						model: parsed.model,
						usage: parsed.usage,
						note: profile.name,
					});
				}

				if ((params.background ?? true) && !shuttingDown) {
					const body = [
						`Subagent [${id}] (${profile.name}) ${record.status}: ${record.description}`,
						record.error ? `Error: ${record.error}` : "",
						record.output ? `\n${truncateText(record.output)}` : "",
					]
						.filter(Boolean)
						.join("\n");
					pi.sendMessage(
						{ customType: "subagent-done", content: body, display: true, details: record },
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
				resolve(record);
			});

			proc.on("error", (err) => {
				record.status = "failed";
				record.finishedAt = new Date().toISOString();
				record.error = err.message;
				writeSubagentRecord(jobsDir, record);
				updateStatus(latestCtx);
				if ((params.background ?? true) && !shuttingDown) {
					pi.sendMessage(
						{ customType: "subagent-done", content: `Subagent [${id}] failed to start: ${err.message}`, display: true, details: record },
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
				resolve(record);
			});
		});

		liveJobs.set(id, jobState);
		updateStatus(ctx);
		return jobState;
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		defaultActive: false,
		description: "Delegate a scoped task to a specialized subagent (research, worker, review, general). Runs in the background by default and wakes you on completion.",
		executionMode: "parallel",
		promptSnippet: "Delegate independent research, edits, or review to a subagent.",
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Profile name: research, worker, review, or general." })),
			description: Type.String({ description: "Short summary of the delegated task." }),
			prompt: Type.String({ description: "Complete instructions for the subagent." }),
			tools: Type.Optional(Type.String({ description: "Optional comma-separated tool list override." })),
			model: Type.Optional(Type.String({ description: "Optional provider/model override." })),
			thinking: Type.Optional(Type.String({ description: "Optional thinking level override." })),
			cwd: Type.Optional(Type.String({ description: "Optional working directory override." })),
			background: Type.Optional(Type.Boolean({ description: "Run asynchronously with automatic completion wakeup (default true)." })),
		}),
		renderCall(args, theme) {
			const defaultAgent = getOrchestratorPreset(mode)?.defaultAgent ?? "general";
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `${args.agent ?? defaultAgent} · ${args.description}`),
				0,
				0,
			);
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const job = startSubagent(params, ctx);
			if (params.background === false) {
				const done = await job.promise;
				if (done.status === "failed") {
					throw new Error(done.error || "Subagent failed.");
				}
				return {
					content: [{ type: "text", text: truncateText(done.output || "(no output)") }],
					details: done,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `Started subagent [${job.record.id}] (${job.record.profile}): ${job.record.description}\nYou will be woken automatically when it finishes.`,
					},
				],
				details: job.record,
			};
		},
	});

	pi.registerTool({
		name: "subagent_manage",
		label: "Manage Subagents",
		defaultActive: false,
		description: "List, inspect, wait on, or cancel subagent jobs.",
		parameters: Type.Object({
			action: StringEnum(["list", "status", "wait", "cancel"] as const),
			job_id: Type.Optional(Type.String()),
		}),
		renderCall(args, theme) {
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent_manage ")) + theme.fg("accent", `${args.action}${args.job_id ? ` ${args.job_id}` : ""}`),
				0,
				0,
			);
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const jobsDir = getSubagentJobsDir();
			if (params.action === "list") {
				const byId = new Map<string, SubagentJobRecord>();
				for (const r of readSubagentRecords(jobsDir)) byId.set(r.id, r);
				for (const [id, j] of liveJobs) byId.set(id, j.record);
				const list = Array.from(byId.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
				if (list.length === 0) return { content: [{ type: "text", text: "No subagent jobs recorded." }], details: { jobs: [] } };
				const text = list.map((j) => `[${j.id}] ${j.status} · ${j.profile} · ${j.description}`).join("\n");
				return { content: [{ type: "text", text }], details: { jobs: list } };
			}

			if (!params.job_id) throw new Error("'job_id' is required.");
			const live = liveJobs.get(params.job_id);
			const rec = live?.record ?? readSubagentRecord(jobsDir, params.job_id);
			if (!rec) throw new Error(`Unknown subagent job '${params.job_id}'.`);

			if (params.action === "cancel" && live && live.record.status === "running") {
				live.cancelled = true;
				live.proc?.kill("SIGTERM");
				const timer = setTimeout(() => {
					if (live.record.status === "running") live.proc?.kill("SIGKILL");
				}, 3000);
				timer.unref?.();
			} else if (params.action === "wait" && live && live.record.status === "running") {
				const aborted = new Promise<void>((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				await Promise.race([live.promise, aborted]);
			}

			const current = live?.record ?? readSubagentRecord(jobsDir, params.job_id) ?? rec;
			const text = [
				`Subagent [${current.id}] (${current.profile}) · ${current.status}: ${current.description}`,
				current.model ? `Model: ${current.model}${current.turns ? ` (${current.turns} turns)` : ""}` : "",
				current.error ? `Error: ${current.error}` : "",
				current.output ? `\n${truncateText(current.output)}` : "",
			]
				.filter(Boolean)
				.join("\n");
			return { content: [{ type: "text", text }], details: current };
		},
	});

	function setMode(next: OrchestratorMode, ctx: ExtensionContext): void {
		mode = next;
		pi.appendEntry(MODE_ENTRY_TYPE, { mode: next });
		syncActiveTools();
		updateStatus(ctx);
		const preset = getOrchestratorPreset(next);
		ctx.ui.notify(
			preset ? `Orchestrator: ${next} (default agent: ${preset.defaultAgent})` : "Orchestrator: off",
			"info",
		);
	}

	async function pickMode(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			setMode(mode === "off" ? "auto" : "off", ctx);
			return;
		}
		const options = [
			"off — Direct mode (subagents disabled)",
			...Object.values(ORCHESTRATOR_PRESETS).map((p) => `${p.name} — ${p.label}`),
		];
		const choice = await ctx.ui.select(`Orchestrator mode (current: ${mode})`, options);
		if (!choice) return;
		const parsed = parseOrchestratorArg(choice.split(" — ")[0] ?? "");
		if (parsed) setMode(parsed, ctx);
	}

	pi.registerCommand("orchestrate", {
		description: "Switch orchestrator mode and subagent tools (/orchestrate [off|auto|research|build|review])",
		getArgumentCompletions: (prefix) => {
			const needle = prefix.trim().toLowerCase();
			const items = ORCHESTRATOR_MODES.filter((m) => m.startsWith(needle)).map((m) => ({
				value: m,
				label: m,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			latestCtx = ctx;
			if (!args.trim()) {
				await pickMode(ctx);
				return;
			}
			const parsed = parseOrchestratorArg(args);
			if (!parsed) {
				ctx.ui.notify(`Usage: /orchestrate [${ORCHESTRATOR_MODES.join("|")}]`, "warning");
				return;
			}
			setMode(parsed, ctx);
		},
	});

	pi.registerShortcut(Key.ctrlShift("o"), {
		description: "Select orchestrator mode",
		handler: async (ctx) => {
			latestCtx = ctx;
			await pickMode(ctx);
		},
	});

	function notifyJobs(ctx: ExtensionContext): void {
		const byId = new Map<string, SubagentJobRecord>();
		for (const r of readSubagentRecords(getSubagentJobsDir())) byId.set(r.id, r);
		for (const [id, j] of liveJobs) byId.set(id, j.record);
		const list = Array.from(byId.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 10);
		ctx.ui.notify(
			list.length === 0 ? "No subagent jobs." : list.map((j) => `[${j.id}] ${j.status} · ${j.profile} · ${j.description}`).join("\n"),
			"info",
		);
	}

	pi.registerCommand("jobs", {
		description: "List active and recent subagent jobs",
		handler: async (_args, ctx) => {
			latestCtx = ctx;
			notifyJobs(ctx);
		},
	});

	pi.registerShortcut(Key.ctrlShift("j"), {
		description: "Show recent subagent jobs",
		handler: async (ctx) => {
			latestCtx = ctx;
			notifyJobs(ctx);
		},
	});
}
