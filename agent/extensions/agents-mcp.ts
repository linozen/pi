import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, ProjectTrustStore, type ExtensionAPI, type McpServerConfig } from "@earendil-works/pi-coding-agent";

// Only import portable fields. Silently dropping unfamiliar access controls or
// passing through Pi's user-only provider auth would change the trust boundary.
const serverKeys = new Set(["type", "command", "args", "env", "cwd", "url", "serverUrl", "headers", "enabled"]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export default function (pi: ExtensionAPI) {
	const registered = new Set<string>();
	pi.on("resources_discover", async (_event, ctx) => {
		if (!ctx.isProjectTrusted() || !pi.getCommands().some(command => command.sourceInfo.path === "builtin:mcp")) return;
		// shortcut: Until Pi recognizes this path as trust-gated, require a saved
		// approval; isProjectTrusted() alone is true by default in bare folders.
		if (new ProjectTrustStore(getAgentDir()).get(ctx.cwd) !== true) return;

		const path = join(ctx.cwd, ".agents", "mcp_config.json");
		let data: unknown;
		try {
			data = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") ctx.ui.notify(`Cannot read valid JSON from ${path}`, "warning");
			return;
		}
		if (!isRecord(data) || !isRecord(data.mcpServers) || Object.keys(data).some(key => key !== "mcpServers" && key !== "$schema")) {
			ctx.ui.notify(`Expected an MCP config with an mcpServers object in ${path}`, "warning");
			return;
		}
		for (const [name, entry] of Object.entries(data.mcpServers)) {
			try {
				if (!isRecord(entry) || Object.keys(entry).some(key => !serverKeys.has(key))) throw new Error();
				const { serverUrl, ...config } = entry;
				if (serverUrl !== undefined) {
					if ("url" in config) throw new Error();
					config.url = serverUrl;
				}
				// Pi validates transport fields and name conflicts at registration.
				pi.registerMcpServer(name, config as McpServerConfig);
				registered.add(name);
			} catch {
				ctx.ui.notify(`Invalid, unsupported, or conflicting MCP server ${JSON.stringify(name)} in ${path}`, "warning");
			}
		}
	});
	pi.on("session_shutdown", () => {
		for (const name of registered) pi.unregisterMcpServer(name);
		registered.clear();
	});
}
