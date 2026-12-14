# Pi Config Repository

Curated Pi configuration (`agent/`) consumed as a Nix flake input (`pi-config`) by Home Manager.

## Rules
- Keep secrets, `auth.json`, `mcp.json`, `sessions/`, caches, and `node_modules` out of git.
- Prefer native Pi features over custom extensions; keep extensions small and dependency-light.
- Verify changes offline before committing:
  `node --test agent/extensions/*/*.test.ts agent/tests/rpc-smoke.test.ts`
