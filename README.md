# Pi configuration

Curated Pi configuration for this workstation and portable agent hosts. Paseo
is the primary interface; the Pi terminal UI remains available as a fallback.
This repository does not include credentials, session history, or local MCP
server configuration. Its agent-side instructions are in `agent/AGENTS.md`.

## Starting Pi

The Mac launchers are defined in the infra checkout at `31.00_infra/mbp/home.nix`:

- `n-pi` / `n-pi-openai`: OpenAI Codex subscription through nono; also usable
  as the terminal fallback. Paseo uses the same sandboxed launcher in RPC mode.
- `n-pi-ap`: legacy workstation-local Aperture launcher, pending migration to
  the project that uses it. Its ignored provider home is not in a fresh clone.

Changes to the Mac launchers require a separately reviewed Nix activation;
that activation can apply unrelated pending changes. The guest fleet has its
own provisioning and is not updated by committing this repository.

## Components

- `agent/settings.json` — package, model and TUI theme settings.
- `agent/extensions/context.ts` — `/context` shows subdirectory instructions added on the last turn; `/context inventory` also scans for available files.
- `agent/extensions/child-skills.ts` — opt-in skill discovery across immediate child projects.
- `agent/extensions/subagents/` and `agent/subagents/` — bounded local
  background subagents and read-only profiles. `/subagents view` and its
  `ctrl+shift+j` shortcut require the Pi TUI; the tools work independently of
  that view. Subagents use available read-only MCP tools when they need external
  evidence. This is a prompt instruction, not a permission boundary; restrict
  write-capable MCP tools in server configuration. Paseo's own agent tools
  depend on daemon access and configuration.
- `agent/extensions/ask-user-question/` — structured questions.
- `agent/extensions/zed-links/` — local Zed file links in the Pi TUI only.
- `agent/extensions/copy-code/` — Pi TUI clipboard shortcut and `/copy-resume-cmd`.
  In a saved session, run `/copy-resume-cmd` to copy a shell command that
  changes to the workspace and resumes that exact session (`n-pi` on this Mac,
  `pi` elsewhere). Paste it into a shell on the same host.
- `agent/extensions/statusline.ts` — Pi TUI footer and `/chatgpt-limit`.
- `agent/extensions/aliases.ts` — quit command aliases.
- `agent/skills/` and `agent/prompts/` — opt-in skills and prompt templates.
  Use `/handoff [scope or recipient]` for a reviewable brief in chat and
  `/verify [scope]` to run the project's documented checks and report gaps.
  The Anki skill requires `dt`.
- `agent/keybindings.json` and `agent/themes/` — Pi TUI presentation.

## Multi-repo workspaces

Open Pi in the target repo by default. To discover child repo skills from a
workspace you trust, launch Pi there with `pi --child-skills` (use `--approve`
only if you intend to grant trust for that run). The flag is scoped to the launch
directory, respects Pi's trust decision and `--no-skills`, and skips symlinked
child, config, and skill roots. Inside an accepted root, Pi's normal skill
loader still applies; enable this only for workspaces whose child skills you
trust. For a persistent, narrower selection, list explicit paths under `skills`
in the workspace's `.pi/settings.json` instead.

## Host-local resources

Aperture models and provider settings, `agent/models.json`, Pi-managed
`agent/bin/` search binaries, and native MCP settings are not tracked. Install
`rg` and `fd` for the host or let Pi provision its platform-specific binaries.
For nono, install its Pi package on the host and link its extension and skill
locally; this Mac uses ignored symlinks at `agent/extensions/nono-sandbox.ts`
and `agent/skills/nono-sandbox`. The nono installer may write a host-specific
package path to `agent/settings.json`; keep that path out of commits.

## Remote Herdr

The MacBook's Herdr socket is intentionally not exposed to Pi. For an explicitly
named remote target, use the Herdr CLI over SSH, for example
`ssh -o BatchMode=yes <host> herdr workspace list`. Pane and agent IDs are
specific to that host and session. Sending input or changing remote state
requires approval of the exact target and action. `/handoff` drafts a brief but
never sends it to a pane or agent.

## Local MCP configuration

Pi reads user-level servers from `agent/mcp.json` and, in trusted projects,
project servers from `.pi/mcp.json`. The user-level file is Git-ignored and
must be configured separately on each host, for example with `pi mcp add`.
The Aperture launcher disables MCP. Credentials and OAuth tokens remain outside
Git. Use `/mcp` to inspect session status and sign in; after editing the file,
run `/reload` or restart Pi. `pi mcp list` checks configured connections, which
requires their services to be available. Pi does not read `.mcp.json`.

The user-level `agents-mcp.ts` extension also reads `.agents/mcp_config.json`
from the session's working directory. No project symlink or Pi-specific file
is needed. Save approval with `/trust` and run `/reload` the first time; the
extension requires saved trust because Pi 1.8 does not prompt for trust for this
path. `--approve` alone does not unlock it, and `--no-approve` or `--no-mcp`
skips it. Only trust projects whose MCP commands and endpoints you have reviewed.

Use the shared `mcpServers` shape: `command`/`args`/`env` for stdio, `url`
(or Antigravity's legacy `serverUrl`) and `headers` for streamable HTTP.
Unsupported entry fields are rejected, not silently dropped. Native `mcp.json`
entries take precedence. Imported servers are visible in Pi's `/mcp`, not
`pi mcp list`; edit the source JSON and reload to change them. Keep credentials
out of project files.

Offline verification: `node --test agent/tests/agents-mcp.test.ts`.

## Rhea guest rollout

`ansible/rhea-pi-config.yml` is the entrypoint for the three isolated Rhea
agent guests. The infra checkout owns their inventory, guest safety policy,
and shared provisioning tasks; it must be present locally. The playbook checks
that the Mac's configured default provider is authenticated on every targeted
guest without printing credentials or refreshing tokens, before changing any
of them. It then copies only the explicitly curated guest resources and sets
all targeted guests to the Mac's provider/model defaults. It does not copy
authentication, local MCP settings, or the Mac's sandbox configuration.

Review the infra and Pi source changes, ensure each guest has its own login,
and obtain explicit operator approval before any production rollout. For example,
with `INFRA` set to the absolute path of the reviewed infra checkout:

```sh
cd "$INFRA/ansible"
ANSIBLE_CONFIG="$PWD/vm.cfg" ansible-playbook "$HOME/.pi/ansible/rhea-pi-config.yml" \
  -e "pi_fleet_infra=$INFRA" --limit rhea_agents
```

## Verification

Before committing, inspect `git status --short --ignored` and ensure runtime
files and credentials remain untracked. Run the extension tests and the offline
RPC startup smoke test (requires `pi` on `PATH`):

```sh
node --test agent/extensions/*/*.test.ts agent/tests/rpc-smoke.test.ts
```

The smoke test uses a temporary home and agent directory, disables MCP, and
checks tool and prompt registration and child-skill trust in the mode Paseo uses. It does
not contact model providers.

For changes to native MCP configuration, use `/mcp` or `pi mcp list`. For
changes to the Mac launchers, validate the Nix source from the infra checkout:

```sh
nix-instantiate --parse mbp/home.nix >/dev/null
```

That syntax check does not activate the configuration or test a live Paseo
session. Verify affected UI interactions in Paseo and, where applicable, the
Pi TUI after `/reload` or restart.
