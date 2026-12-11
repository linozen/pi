import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Only disabled fixtures: no server processes, network calls, or real credentials.
test("Pi auto-loads compatible MCP entries only with saved trust and built-in MCP enabled", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-agents-mcp-")));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const agent = join(home, "agent");
	const fixture = { command: "false", enabled: false };
	function launch(flags: string[] = [], mcp = true) {
		const request = mcp ? { type: "prompt", message: "/mcp" } : { type: "get_commands" };
		const result = spawnSync("pi", ["--mode", "rpc", "--offline", "--no-session", ...flags], {
			cwd,
			env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent },
			input: JSON.stringify({ ...request, id: "probe" }) + "\n",
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const records = result.stdout.trim().split("\n").map(line => JSON.parse(line));
		const reply = records.find(record => record.type === "response" && record.id === "probe");
		assert.equal(reply?.success, true, result.stdout);
		if (mcp) assert.equal(reply.data.disposition, "handled");
		else assert.ok(!reply.data.commands.some(command => command.sourceInfo.path === "builtin:mcp"));
		return records.map(record => record.message).filter(Boolean).join("\n");
	}

	try {
		mkdirSync(join(cwd, ".agents"), { recursive: true });
		mkdirSync(join(agent, "extensions"), { recursive: true });
		copyFileSync(new URL("../extensions/agents-mcp.ts", import.meta.url), join(agent, "extensions/agents-mcp.ts"));
		writeFileSync(join(cwd, ".agents/mcp_config.json"), JSON.stringify({ mcpServers: {
			portable: fixture,
			legacy: { serverUrl: "https://example.invalid/mcp", enabled: false },
			collision: fixture,
			providerAuth: { url: "https://example.invalid/mcp", enabled: false, auth: { provider: "openai" } },
			unknownFilter: { ...fixture, includeTools: ["read"] },
			invalidCommand: { ...fixture, command: 42 },
		} }));
		for (const flags of [[], ["--approve"]]) {
			assert.doesNotMatch(launch(flags), /portable|providerAuth/);
		}

		writeFileSync(join(agent, "trust.json"), JSON.stringify({ [cwd]: true }));
		const trusted = launch();
		assert.match(trusted, /portable: disabled/);
		assert.match(trusted, /legacy: disabled/);
		for (const name of ["providerAuth", "unknownFilter", "invalidCommand"]) {
			assert.ok(trusted.includes(`Invalid, unsupported, or conflicting MCP server "${name}"`), trusted);
			assert.doesNotMatch(trusted, new RegExp(`${name}: disabled`));
		}
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { collision: { ...fixture, exposure: "hidden" } } }));
		const withNative = launch();
		assert.match(withNative, /collision: disabled \(hidden\)/);
		assert.doesNotMatch(withNative, /collision: disabled \(codemode\)/);
		assert.doesNotMatch(launch(["--no-approve"]), /portable|legacy|collision|providerAuth/);
		assert.doesNotMatch(launch(["--no-mcp"], false), /portable|providerAuth/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
