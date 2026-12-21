# Installed project skills

`bunx skills@latest` installs project skills here and records them in `skills-lock.json`, lock format version 2. Claude Code reads the same copies through committed relative links at `.claude/skills/<name>`. Codex and OpenCode read this directory directly. Run the CLI through `bunx`: `npx` rejects the root `package.json` overrides with `Override without name`.

For a local skill, edit `packages/skills/<name>` and symlink `.agents/skills/<name>` to `../../packages/skills/<name>` (with `.claude/skills/<name>` pointing to `../../.agents/skills/<name>`). `bun run skills:check` verifies every local skill link matches its source under `packages/skills`. For an upstream skill, use its GitHub source with `bunx skills@latest add <repo> --skill <name> --agent claude-code codex opencode --yes` when refreshing it. Pin an upstream skill whose source keeps moving by appending the commit, as in `owner/repo#<commit>`, which records a `ref` in the lock. `bunx skills@latest experimental_install --frozen-lockfile --agent claude-code codex opencode` restores upstream copies and Claude links from the lock, and fails when a source no longer matches its locked content hash.

Local lock entries point at Fluncle-owned sources under `packages/skills`. GitHub entries are upstream work redistributed under their own licences; fix those at their source.
