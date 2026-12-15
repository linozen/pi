import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createTasksController,
	formatStepsText,
	formatWidgetSummary,
	normalizeSteps,
	parseSubagentsPayload,
	readJobRecord,
	readJobRecords,
	readLogTail,
	writeJobRecord,
	type ActiveSubagentItem,
	type BgJobRecord,
	type TasksSessionContext,
	type WidgetTheme,
} from "./core.ts";

const PLAIN_THEME: WidgetTheme = {
	fg: (_color, text) => text,
	bold: (text) => text,
	strikethrough: (text) => text,
};

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

test("normalizeSteps trims titles, drops blanks, and defaults invalid statuses", () => {
	const items = normalizeSteps([
		{ title: "  Inspect auth  ", status: "done" },
		{ title: "   " },
		{ title: "Verify tests", status: "in_progress" },
		{ title: "Optional lint", status: "skipped" },
		{ title: "Legacy status", status: "unknown" as any },
	]);
	assert.deepEqual(items, [
		{ title: "Inspect auth", status: "done" },
		{ title: "Verify tests", status: "in_progress" },
		{ title: "Optional lint", status: "skipped" },
		{ title: "Legacy status", status: "pending" },
	]);
});

test("formatWidgetSummary combines step statuses, background jobs, and subagents", () => {
	const steps = normalizeSteps([
		{ title: "Step A", status: "done" },
		{ title: "Step B", status: "in_progress" },
		{ title: "Step C", status: "pending" },
		{ title: "Step D", status: "skipped" },
		{ title: "Step E", status: "failed" },
	]);
	const jobs: BgJobRecord[] = [
		{ id: "abc123", label: "cargo test", command: "cargo test", cwd: "/tmp", status: "running", startedAt: "2026-12-14T09:00:00Z", logPath: "/tmp/a.log" },
		{ id: "def456", label: "done job", command: "echo ok", cwd: "/tmp", status: "done", startedAt: "2026-12-14T08:00:00Z", logPath: "/tmp/b.log" },
	];
	const subagents: ActiveSubagentItem[] = [
		{ id: "sub111", profile: "research", description: "Inspect API routes" },
	];
	const summary = formatWidgetSummary(steps, jobs, subagents);
	assert.ok(summary);
	assert.equal(summary.title, "Tasks 1/5 · 1 bg · 1 agent");
	assert.equal(summary.collapsedLine, "▸ Tasks 1/5 · 1 bg · 1 agent · ▶ Step B");
	assert.deepEqual(
		summary.lines.map((l) => [l.kind, l.symbol]),
		[
			["done", "✓"],
			["in_progress", "▶"],
			["pending", "○"],
			["skipped", "⊘"],
			["failed", "✕"],
			["job", "⚙"],
			["subagent", "◈"],
		],
	);
	assert.equal(summary.lines[6].meta, "(research · sub111)");
	assert.match(formatStepsText(steps), /^Steps \(1\/5 done\):\n✓ Step A/);
	assert.equal(formatStepsText([]), "No steps.");
	assert.equal(formatWidgetSummary([], [jobs[1]], []), null);
});

test("formatWidgetSummary collapsedLine follows priority order", () => {
	const runningJob: BgJobRecord = {
		id: "j1",
		label: "run build",
		command: "npm run build",
		cwd: "/tmp",
		status: "running",
		startedAt: "2026-12-14T09:00:00Z",
		logPath: "/tmp/j1.log",
	};
	const subagent: ActiveSubagentItem = { id: "s1", profile: "worker", description: "Edit config" };

	// in_progress > subagent > bg job > pending > all done
	assert.equal(
		formatWidgetSummary(
			[{ title: "Draft plan", status: "pending" }, { title: "Code fix", status: "in_progress" }],
			[runningJob],
			[subagent],
		)?.collapsedLine,
		"▸ Tasks 0/2 · 1 bg · 1 agent · ▶ Code fix",
	);

	assert.equal(
		formatWidgetSummary(
			[{ title: "Draft plan", status: "pending" }],
			[runningJob],
			[subagent],
		)?.collapsedLine,
		"▸ Tasks 0/1 · 1 bg · 1 agent · ◈ worker: Edit config",
	);

	assert.equal(
		formatWidgetSummary(
			[{ title: "Draft plan", status: "pending" }],
			[runningJob],
			[],
		)?.collapsedLine,
		"▸ Tasks 0/1 · 1 bg · ⚙ run build",
	);

	assert.equal(
		formatWidgetSummary([{ title: "Draft plan", status: "pending" }], [], [])?.collapsedLine,
		"▸ Tasks 0/1 · ○ Draft plan",
	);

	assert.equal(
		formatWidgetSummary(
			[{ title: "Done step", status: "done" }, { title: "Skipped step", status: "skipped" }],
			[],
			[],
		)?.collapsedLine,
		"▸ Tasks 1/2 · all done",
	);
});

test("tasks controller pins bottom widget, tracks subagents, toggles collapse, truncates width, and clears", () => {
	const entries: Array<{ customType: string; data: unknown }> = [];
	const widgetCalls: Array<{
		id: string;
		factory: ((tui: unknown, theme: WidgetTheme) => { invalidate(): void; render(width: number): string[] }) | undefined;
		options: { placement?: "aboveEditor" | "belowEditor" } | undefined;
	}> = [];
	const notifications: string[] = [];

	const ctx: TasksSessionContext = {
		hasUI: true,
		sessionManager: {
			getBranch: () => [],
		},
		ui: {
			setWidget(id, factory, options) {
				widgetCalls.push({ id, factory, options });
			},
			notify(message) {
				notifications.push(message);
			},
		},
	};

	const controller = createTasksController({
		pi: {
			appendEntry(customType, data) {
				entries.push({ customType, data });
			},
		},
		listJobs: () => [],
	});

	controller.setSteps(
		[
			{ title: "Inspect existing repository layout", status: "done" },
			{ title: "Implement bottom task widget layout", status: "in_progress" },
		],
		ctx,
	);

	const firstCall = widgetCalls.at(-1)!;
	assert.equal(firstCall.id, "steps");
	assert.deepEqual(firstCall.options, { placement: "belowEditor" });
	assert.ok(firstCall.factory);
	const expandedLines = firstCall.factory({}, PLAIN_THEME).render(30);
	assert.equal(expandedLines.length, 3);
	for (const line of expandedLines) {
		assert.ok(stripAnsi(line).length <= 30, `Line exceeded width 30: ${line}`);
	}
	assert.match(expandedLines[0], /▾ Tasks 1\/2/);
	assert.match(expandedLines[1], /✓ Inspect/);
	assert.match(expandedLines[2], /▶ Implement/);

	controller.setSubagents(parseSubagentsPayload([{ id: "abc", profile: "review", description: "Audit edge cases" }]));
	const withSubagentCall = widgetCalls.at(-1)!;
	assert.deepEqual(withSubagentCall.options, { placement: "belowEditor" });
	const withSubagentLines = withSubagentCall.factory!({}, PLAIN_THEME).render(80);
	assert.equal(withSubagentLines.length, 4);
	assert.match(withSubagentLines[0], /Tasks 1\/2 · 1 agent/);
	assert.match(withSubagentLines[3], /◈ Audit edge cases \(review · abc\)/);

	// Toggle collapsed via /steps toggle or Ctrl+Shift+T
	controller.handleStepsCommand("toggle", ctx);
	const collapsedCall = widgetCalls.at(-1)!;
	const collapsedLines = collapsedCall.factory!({}, PLAIN_THEME).render(30);
	assert.equal(collapsedLines.length, 1);
	assert.ok(stripAnsi(collapsedLines[0]).length <= 30);
	assert.match(collapsedLines[0], /▸ Tasks 1\/2/);

	// Toggle back to expanded
	assert.equal(controller.toggle(ctx), false);
	assert.equal(widgetCalls.at(-1)!.factory!({}, PLAIN_THEME).render(80).length, 4);

	// Clear subagents then /steps clear unsets the belowEditor widget
	controller.setSubagents([]);
	controller.handleStepsCommand("clear", ctx);
	const clearedCall = widgetCalls.at(-1)!;
	assert.equal(clearedCall.id, "steps");
	assert.equal(clearedCall.factory, undefined);
	assert.deepEqual(clearedCall.options, { placement: "belowEditor" });
	assert.equal(notifications.at(-1), "Cleared steps.");
	assert.equal(entries.at(-1)?.customType, "steps:state");
});

test("background job records and log tails persist on disk", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tasks-test-"));
	try {
		const logPath = join(dir, "bg-111111.log");
		writeFileSync(logPath, "line1\nline2\nline3\n", "utf8");
		const rec: BgJobRecord = {
			id: "111111",
			label: "test cmd",
			command: "echo hi",
			cwd: dir,
			pid: 4242,
			status: "running",
			startedAt: "2026-12-14T09:00:00Z",
			logPath,
		};
		writeJobRecord(dir, rec);
		assert.deepEqual(readJobRecord(dir, "111111"), rec);
		assert.equal(readJobRecords(dir).length, 1);
		assert.equal(readLogTail(logPath, 2), "line2\nline3");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
