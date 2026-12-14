import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	formatStepsText,
	formatWidgetSummary,
	normalizeSteps,
	readJobRecord,
	readJobRecords,
	readLogTail,
	writeJobRecord,
	type BgJobRecord,
} from "./core.ts";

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

test("formatWidgetSummary combines all step statuses and active background jobs", () => {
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
	const summary = formatWidgetSummary(steps, jobs);
	assert.ok(summary);
	assert.equal(summary.title, "Steps 1/5 · 1 bg running");
	assert.deepEqual(
		summary.lines.map((l) => [l.kind, l.text[0]]),
		[
			["done", "✓"],
			["in_progress", "▶"],
			["pending", "○"],
			["skipped", "⊘"],
			["failed", "✕"],
			["job", "⚙"],
		],
	);
	assert.match(formatStepsText(steps), /^Steps \(1\/5 done\):\n✓ Step A/);
	assert.equal(formatStepsText([]), "No steps.");
	assert.equal(formatWidgetSummary([], [jobs[1]]), null);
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
