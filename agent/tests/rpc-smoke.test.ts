import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

async function* records(stdout: AsyncIterable<string>) {
	let pending = "";
	for await (const chunk of stdout) {
		pending += chunk;
		const lines = pending.split("\n");
		pending = lines.pop()!;
		for (const line of lines) yield JSON.parse(line);
	}
}

async function withPi(cwd: string, home: string, run: (request: (type: string, fields?: object) => Promise<any>) => Promise<void>) {
	const extensions = [
		"aliases.ts",
		"agents-mcp.ts",
		"ask-user-question/index.ts",
		"copy-code/index.ts",
		"statusline.ts",
		"tasks/index.ts",
		"orchestrator/index.ts",
	];
	const piBin = process.env.PI_BIN || "pi";
	const child = spawn(
		piBin,
		[
			"--mode",
			"rpc",
			"--offline",
			"--no-session",
			"--no-mcp",
			...extensions.flatMap((p) => ["--extension", fileURLToPath(new URL(`../extensions/${p}`, import.meta.url))]),
			...["handoff", "verify"].flatMap((name) => ["--prompt-template", fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url))]),
		],
		{
			cwd,
			env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, "agent") },
			timeout: 15_000,
			killSignal: "SIGKILL",
		},
	);
	const exited = once(child, "exit");
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	const output = records(child.stdout.setEncoding("utf8"));
	let seq = 0;
	try {
		await run(async (type, fields) => {
			const id = String(++seq);
			child.stdin.write(JSON.stringify({ type, id, ...fields }) + "\n");
			for (;;) {
				const next = await output.next();
				assert.ok(!next.done, `Pi stopped before replying to ${type}: ${stderr}`);
				if (next.value.type !== "response" || next.value.id !== id) continue;
				assert.equal(next.value.success, true, next.value.error);
				return next.value.data;
			}
		});
	} finally {
		child.stdin.end();
		for await (const _ of output) {
			// drain remaining shutdown messages so stdout reaches EOF without EPIPE
		}
		const [code] = await exited;
		assert.equal(code, 0, stderr);
	}
}

test("Pi RPC starts cleanly and loads pruned extensions, prompts, steps, and orchestrator mode", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-rpc-smoke-"));
	const cwd = join(root, "workspace");
	const home = join(root, "home");
	try {
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(home, "agent"), { recursive: true });
		writeFileSync(join(home, "agent/settings.json"), "{}");

		await withPi(cwd, home, async (request) => {
			const { commands } = await request("get_commands");
			const names = new Set(commands.map((c: { name: string }) => c.name));
			for (const cmd of ["steps", "orchestrate", "jobs", "copy-resume-cmd", "exit"]) {
				assert.ok(names.has(cmd), `Missing command: ${cmd}`);
			}
			for (const p of ["handoff", "verify"]) {
				assert.ok(commands.some((c: { name: string; source: string }) => c.name === p && c.source === "prompt"), `Missing prompt: ${p}`);
			}

			for (const msg of ["/orchestrate research", "/steps", "/steps toggle", "/steps clear", "/jobs", "/orchestrate off"]) {
				const res = await request("prompt", { message: msg });
				assert.equal(res.disposition, "handled", msg);
			}

			const { entries } = await request("get_entries");
			const orchEntries = entries.filter((e: { customType?: string }) => e.customType === "orchestrator:mode");
			assert.equal(orchEntries.length, 2, "Expected two orchestrator:mode entries");
			assert.equal(orchEntries[0].data.mode, "research");
			assert.equal(orchEntries[1].data.mode, "off");
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
