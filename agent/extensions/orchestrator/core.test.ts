import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildSubagentArgs,
	discoverProfiles,
	extractJsonResult,
	getOrchestratorPreset,
	parseOrchestratorArg,
	parseProfile,
} from "./core.ts";

test("parseOrchestratorArg and getOrchestratorPreset resolve modes and aliases", () => {
	assert.equal(parseOrchestratorArg("on"), "auto");
	assert.equal(parseOrchestratorArg("OFF"), "off");
	assert.equal(parseOrchestratorArg("research"), "research");
	assert.equal(parseOrchestratorArg("build"), "build");
	assert.equal(parseOrchestratorArg("review"), "review");
	assert.equal(parseOrchestratorArg("unknown"), null);
	assert.equal(parseOrchestratorArg("   "), null);

	assert.equal(getOrchestratorPreset("off"), undefined);
	assert.equal(getOrchestratorPreset("research")?.defaultAgent, "research");
	assert.equal(getOrchestratorPreset("build")?.defaultAgent, "worker");
	assert.equal(getOrchestratorPreset("review")?.defaultAgent, "review");
	assert.equal(getOrchestratorPreset("auto")?.defaultAgent, "general");
});

test("parseProfile reads frontmatter and body prompt", () => {
	const prof = parseProfile(
		`---
description: Fast search agent
tools: read, grep, find
thinking: low
no_extensions: true
---
Return verified lines only.
`,
		"scout",
	);
	assert.equal(prof.name, "scout");
	assert.equal(prof.description, "Fast search agent");
	assert.deepEqual(prof.tools, ["read", "grep", "find"]);
	assert.equal(prof.thinking, "low");
	assert.equal(prof.noExtensions, true);
	assert.equal(prof.systemPrompt, "Return verified lines only.");
});

test("discoverProfiles loads user and project overrides", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-orch-test-"));
	try {
		const agentSub = join(root, "agent/subagents");
		const projSub = join(root, "proj/.pi/subagents");
		mkdirSync(agentSub, { recursive: true });
		mkdirSync(projSub, { recursive: true });
		writeFileSync(join(agentSub, "research.md"), "---\ntools: read\n---\nUser research");
		writeFileSync(join(projSub, "research.md"), "---\ntools: read,grep\n---\nProject research");
		const profiles = discoverProfiles(join(root, "proj"), join(root, "agent"));
		assert.equal(profiles.get("research")?.systemPrompt, "Project research");
		assert.deepEqual(profiles.get("research")?.tools, ["read", "grep"]);
		assert.equal(profiles.get("worker")?.model, "openai-codex/gpt-6.2-sol");
		assert.ok(buildSubagentArgs(profiles.get("worker")!, { prompt: "Run check" }).includes("openai-codex/gpt-6.2-sol"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("buildSubagentArgs builds expected headless JSON flags", () => {
	const prof = parseProfile("---\ntools: read,grep\nthinking: medium\nno_extensions: true\n---\nPrompt body", "research");
	const args = buildSubagentArgs(prof, { prompt: "Find auth handler", model: "openai-codex/gpt-5.4" });
	assert.deepEqual(args, [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-mcp",
		"--tools",
		"read,grep",
		"--model",
		"openai-codex/gpt-5.4",
		"--thinking",
		"medium",
		"--no-extensions",
		"--append-system-prompt",
		"Prompt body",
		"Find auth handler",
	]);
});

test("extractJsonResult aggregates turns, usage, text, and errors", () => {
	const events = [
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.4",
				content: [{ type: "text", text: "Partial" }],
				usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
			},
		}),
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.4",
				content: [{ type: "text", text: "Final answer" }],
				usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0.02, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.06 } },
			},
		}),
	].join("\n");
	const res = extractJsonResult(events);
	assert.equal(res.text, "Final answer");
	assert.equal(res.turns, 2);
	assert.equal(res.provider, "openai-codex");
	assert.equal(res.model, "gpt-5.4");
	assert.equal(res.usage.totalTokens, 47);
	assert.ok(Math.abs(res.usage.cost.total - 0.09) < 1e-9);
});
