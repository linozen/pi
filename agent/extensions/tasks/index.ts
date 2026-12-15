import { closeSync, openSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	createTasksController,
	ensureJobsDir,
	getJobsDir,
	readJobRecord,
	readJobRecords,
	readLogTail,
	writeJobRecord,
	type BgJobRecord,
} from "./core.ts";

const STEP_STATUS_SCHEMA = StringEnum(["pending", "in_progress", "done", "skipped", "failed"] as const);
const STEPS_ACTIONS = ["toggle", "clear"] as const;

function isPidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export default function tasksExtension(pi: ExtensionAPI) {
	const liveProcs = new Map<string, ChildProcess>();
	const liveRecords = new Map<string, BgJobRecord>();
	let shuttingDown = false;

	function currentJobsDir(): string {
		return getJobsDir();
	}

	function listJobs(): BgJobRecord[] {
		const byId = new Map<string, BgJobRecord>();
		for (const rec of readJobRecords(currentJobsDir())) {
			if (rec.status === "running" && !liveProcs.has(rec.id) && !isPidAlive(rec.pid)) {
				rec.status = "failed";
				rec.finishedAt = rec.finishedAt || new Date().toISOString();
				writeJobRecord(currentJobsDir(), rec);
			}
			byId.set(rec.id, rec);
		}
		for (const [id, rec] of liveRecords) {
			byId.set(id, rec);
		}
		return Array.from(byId.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
	}

	const controller = createTasksController({
		pi,
		listJobs,
		truncate: truncateToWidth,
	});

	pi.events.on("tasks:subagents", (payload) => {
		controller.setSubagents(payload);
	});

	for (const ev of ["session_start", "session_switch", "session_tree", "session_fork"] as const) {
		pi.on(ev, (_event, ctx) => controller.restoreFromSession(ctx));
	}

	pi.on("session_shutdown", () => {
		shuttingDown = true;
	});

	pi.registerTool({
		name: "update_steps",
		label: "Update Steps",
		description: "Show and update a live session checklist for multi-step work. Pass the full ordered list each call (or [] to clear). Survives compaction, /resume, and branching.",
		promptSnippet: "Show and update a live checklist for multi-step work (3+ steps).",
		promptGuidelines: [
			"Use update_steps for multi-step work (3+ steps): pass the full ordered list each call, mark active step(s) in_progress, and mark all done when finished. Skip for 1-2 step tasks or pure questions.",
		],
		parameters: Type.Object({
			steps: Type.Array(
				Type.Object({
					title: Type.String({ description: "Short imperative title (2-6 words)." }),
					status: STEP_STATUS_SCHEMA,
				}),
				{ description: "Full ordered list of steps (replaces previous list; pass [] to clear)." },
			),
		}),
		renderCall(args, theme) {
			const list = Array.isArray(args.steps) ? args.steps : [];
			const label = list.length === 0
				? "clear"
				: `${list.filter((s: { status?: string }) => s.status === "done").length}/${list.length}`;
			return new Text(theme.fg("toolTitle", theme.bold("update_steps ")) + theme.fg("accent", label), 0, 0);
		},
		renderResult(result, _options, theme) {
			const text = result.content.find((c) => c.type === "text")?.text ?? "";
			return new Text(theme.fg("muted", text), 0, 0);
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return controller.setSteps(params.steps ?? [], ctx);
		},
	});

	pi.registerTool({
		name: "bg_run",
		label: "Background Run",
		description: "Run a long shell command in the background, stream logs to disk, and wake the agent automatically when it completes.",
		executionMode: "parallel",
		promptSnippet: "Run slow builds/tests in the background with automatic completion notification.",
		parameters: Type.Object({
			command: Type.String({ description: "Shell command executed with bash -lc." }),
			label: Type.Optional(Type.String({ description: "Short description shown in status and logs." })),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to session cwd)." })),
		}),
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("bg_run ")) + theme.fg("accent", args.label || args.command), 0, 0);
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			controller.setCtx(ctx);
			const jobsDir = ensureJobsDir(currentJobsDir());
			const jobId = randomBytes(3).toString("hex");
			const logPath = join(jobsDir, `bg-${jobId}.log`);
			const cwd = params.cwd || ctx.cwd;
			const label = params.label?.trim() || params.command.slice(0, 60);

			const fd = openSync(logPath, "a");
			let child: ChildProcess;
			try {
				child = spawn("bash", ["-lc", params.command], {
					cwd,
					stdio: ["ignore", fd, fd],
				});
			} catch (err) {
				closeSync(fd);
				throw err;
			}
			closeSync(fd);

			const record: BgJobRecord = {
				id: jobId,
				label,
				command: params.command,
				cwd,
				pid: child.pid,
				status: "running",
				startedAt: new Date().toISOString(),
				logPath,
			};
			liveProcs.set(jobId, child);
			liveRecords.set(jobId, record);
			writeJobRecord(jobsDir, record);
			controller.refreshUI(ctx);

			child.on("close", (code, sig) => {
				liveProcs.delete(jobId);
				const prev = liveRecords.get(jobId) ?? record;
				const updated: BgJobRecord = {
					...prev,
					status: sig ? "killed" : code === 0 ? "done" : "failed",
					exitCode: code,
					finishedAt: new Date().toISOString(),
				};
				liveRecords.set(jobId, updated);
				writeJobRecord(jobsDir, updated);
				controller.refreshUI();

				if (shuttingDown) return;
				const tail = readLogTail(logPath, 25);
				const body = [
					`Background job [${jobId}] (${label}) finished: ${updated.status} (exit ${code ?? sig ?? "?"})`,
					`Log: ${logPath}`,
					tail ? `\n${tail}` : "",
				].join("\n");
				pi.sendMessage(
					{ customType: "bg-job-done", content: body, display: true, details: updated },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			});

			child.on("error", (err) => {
				liveProcs.delete(jobId);
				const updated: BgJobRecord = {
					...record,
					status: "failed",
					finishedAt: new Date().toISOString(),
				};
				liveRecords.set(jobId, updated);
				writeJobRecord(jobsDir, updated);
				controller.refreshUI();
				if (!shuttingDown) {
					pi.sendMessage(
						{ customType: "bg-job-done", content: `Background job [${jobId}] failed to spawn: ${err.message}`, display: true, details: updated },
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
			});

			return {
				content: [
					{
						type: "text",
						text: `Started background job ${jobId} (pid ${child.pid ?? "?"})\nLabel: ${label}\nLog: ${logPath}\nYou will be woken automatically when it finishes.`,
					},
				],
				details: record,
			};
		},
	});

	pi.registerTool({
		name: "bg_manage",
		label: "Manage Background Jobs",
		description: "List, inspect logs/status, or kill persistent background shell jobs.",
		parameters: Type.Object({
			action: StringEnum(["list", "status", "kill"] as const),
			job_id: Type.Optional(Type.String()),
			tail_lines: Type.Optional(Type.Number()),
		}),
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("bg_manage ")) + theme.fg("accent", `${args.action}${args.job_id ? ` ${args.job_id}` : ""}`), 0, 0);
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			controller.setCtx(ctx);
			const jobsDir = currentJobsDir();
			if (params.action === "list") {
				const jobs = listJobs();
				if (jobs.length === 0) return { content: [{ type: "text", text: "No background jobs recorded." }], details: { jobs: [] } };
				const text = jobs
					.map((j) => `[${j.id}] ${j.status} · ${j.label} (pid ${j.pid ?? "?"}, exit ${j.exitCode ?? "-"})`)
					.join("\n");
				return { content: [{ type: "text", text }], details: { jobs } };
			}

			if (!params.job_id) throw new Error("'job_id' is required.");
			const rec = liveRecords.get(params.job_id) ?? readJobRecord(jobsDir, params.job_id);
			if (!rec) throw new Error(`Unknown background job '${params.job_id}'.`);

			if (params.action === "kill") {
				const proc = liveProcs.get(params.job_id);
				if (proc && rec.status === "running") {
					proc.kill("SIGTERM");
					const timer = setTimeout(() => {
						if (liveProcs.has(params.job_id!)) proc.kill("SIGKILL");
					}, 3000);
					timer.unref?.();
				} else if (rec.status === "running" && isPidAlive(rec.pid)) {
					process.kill(rec.pid!, "SIGTERM");
				}
				rec.status = "killed";
				rec.finishedAt = new Date().toISOString();
				writeJobRecord(jobsDir, rec);
				controller.refreshUI(ctx);
			}

			const tail = readLogTail(rec.logPath, params.tail_lines ?? 40);
			const text = [
				`Job [${rec.id}] (${rec.status}) — ${rec.label}`,
				`Command: ${rec.command}`,
				`Log: ${rec.logPath}`,
				tail ? `\n${tail}` : "\n(no output yet)",
			].join("\n");
			return { content: [{ type: "text", text }], details: rec };
		},
	});

	pi.registerShortcut(Key.ctrlShift("t"), {
		description: "Toggle bottom task list",
		handler: async (ctx: ExtensionContext) => {
			controller.toggle(ctx);
		},
	});

	pi.registerCommand("steps", {
		description: "Show, toggle, or clear steps and active tasks (/steps [toggle|clear])",
		getArgumentCompletions: (prefix) => {
			const needle = prefix.trim().toLowerCase();
			const items = STEPS_ACTIONS.filter((a) => a.startsWith(needle)).map((a) => ({
				value: a,
				label: a,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			controller.handleStepsCommand(args, ctx);
		},
	});
}
