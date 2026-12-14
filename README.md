# Pi Configuration

Curated configuration for [Pi](https://pi.dev) deployed immutably via Nix Home Manager (`pi-config` flake input in `31.00_infra`).

## Contents

- `agent/AGENTS.md`, `agent/settings.json`, `agent/keybindings.json`, `agent/themes/`
- `agent/extensions/`:
  - `tasks/` (`update_steps`, `bg_run`, `bg_manage`, `/steps`) — session-persisted step checklist + persistent background shell jobs with log files and completion wakeups
  - `orchestrator/` (`/orchestrate [off|auto|research|build|review]`, `Ctrl+Shift+O`, `/jobs`, `Ctrl+Shift+J`, gated `subagent` & `subagent_manage`) — unified orchestrator profile toggle that activates subagent delegation and usage tracking on demand
  - `ask-user-question/` (`ask_user_question`) — interactive multiple-choice clarifications
  - `agents-mcp.ts` — project `.agents/mcp_config.json` loader for trusted directories
  - `statusline.ts` — one-line footer with context/cost stats and thinking level
  - `copy-code/` (`Ctrl+Shift+Y`, `/copy-resume-cmd`) and `aliases.ts` (`/exit`, `/q`, `/bye`)
- `agent/subagents/`: `research`, `worker`, `review`, `general`
- `agent/prompts/`: `/handoff`, `/verify`
- `agent/skills/`: `align`, `anki-card-creation`

## Tests

```sh
node --test agent/extensions/*/*.test.ts agent/tests/rpc-smoke.test.ts
```

After pushing updates to `main`, bump on Nix-managed hosts via `nix flake update pi-config && nix-config-switch`.
