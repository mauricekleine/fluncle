# Repository Instructions

Concise rules for working in Fluncle. User instructions override this file; nested docs and skills override root guidance for their scope; system/tool safety rules win on conflict (note the conflict). Prefer the smallest complete change.

## Operating Posture

Fluncle operates at small-team, experimental stakes. Move fast on reversible product, UI, and media bets; slow down and verify thoroughly on irreversible migrations, auth, admin boundaries, published artifacts, and public-repo secrecy. Search before building, fix root causes, verify the complete outcome, and leave every file or boundary you touch cleaner than you found it. Fix small problems in files already in scope; report out-of-scope findings rather than widening the PR (exempt read-only reviews). Default unresolved in-scope choices inside a PR and log them in the PR body's assumption ledger (choice, alternative, commit to revert). Write canonical docs in present tense and plain, direct language with zero em dashes, reconciling or deleting competing rules before adding new ones.

Apply these design checks silently (never name them in prose, code, or reviews):

- **Partial evaluation:** substitute today's known facts (`N`, how to undo the simpler version, what breaks without the change) and prune unreachable branches; an irreversible loss or public-secret leak is a valid witness.
- **Zero-noun base and witness:** draft the version with no new role, tier, flag, list, or service first; every added mechanism requires a concrete execution that fails without it and succeeds with it.
- **Exception as bug report:** when a fix adds a skip list or special case, fix the underlying rule or bottleneck instead.
- **Cut the execution trace:** stop immediately after every external effect, trace who owns the residue and how recovery converges, and preserve distinct failure states (success, rejection, unknown) without silent erasure.
- **Perturb the constant:** name what a green test or benchmark holds fixed and vary that axis before trusting it or adding caches.

## Public Repo & Operator Boundary

- **Open source and public (`github.com/mauricekleine/fluncle`).** Everything committed is world-readable forever.
- NEVER commit secret values (tokens, keys, passwords) or the secret/topology map: concrete `op://<vault>/<item>` paths, hostnames, IPs, identifying service ports, internal URLs, tailnet names, webhook URLs, or local `/Users/...` paths. Use placeholders (`op://$FLUNCLE_1PASSWORD_ENV_ITEM/<field>`) and keep concrete operator recipes in private operator skills. Well-known default/conventional ports (Tailscale UDP 41641, alt-SSH 2222) and allowlisted public runtime identifiers in `.gitleaks.toml` are fine.
- This repo builds, runs, tests, and deploys without private operator docs. The `mk-repos` skill maps repo relationships. Never read secrets through the sweep host's service account; when the Mac's 1Password is locked, use the M5 service account or wait.

## Git & External Effects

- MUST: Keep the main checkout read-only apart from `git pull`; work in a Worktrunk worktree (`wt switch -c <branch>`) off `main`. Deliver as a PR and shepherd with `mk-pr-shepherd` (`mk-agent-orchestration` for delegation). For draft-guarded CI, keep the PR draft through local checks and review, mark ready once for protected contexts, then follow the normal reviewed PR path.
- NEVER disable commit signing (`commit.gpgsign=false`) without explicit user approval; retry signing helper failures with elevated permissions first. On headless runs without 1Password SSH agent, push over HTTPS with `git -c credential.helper='!gh auth git-credential'`.
- Reviewed PRs merged by `hyperspeed-ci` are the approved deploy path. Ask before destructive operations, direct pushes to `main`, manual deploys, paid infra changes, bulk sends, credential rotations, or publishing to Spotify, Telegram, Discord, or Cloudflare outside CI.
- After merge, run `bun run deploy:verify <merged-sha>` and resolve failures. See [docs/quality-system.md#deploy-completion-and-fallback](./docs/quality-system.md#deploy-completion-and-fallback).

## Machine Roles & Routing

- Run `uname -s` first (on Linux neither Mac role applies); on macOS key off `M5` / `M2` in `sysctl -n machdep.cpu.brand_string`. See [docs/live-show-setup.md](./docs/live-show-setup.md).
- **M5:** browser, prod CLI, OBS, masters, `ffmpeg`, distribute, live glass/bridge (sliding render window: 3 concurrent attended, 4 max overnight). **M2:** Rekordbox, DDJ-FLX4, `master.db`, `fluncle-mixtapes`/`fluncle-rekordbox-sync`, `m2-sender`/`deckwatch`. Large multi-GB media uploads run directly in an operator Terminal on M5 (see [fluncle-mixtapes](./packages/skills/fluncle-mixtapes)).
- Use `mk-agent-orchestration` for delegation and review. Work requiring `copywriting-fluncle` or `canon-reviewer` uses a Claude-capable executor.

## Work Standard & Commands

- Inspect existing patterns and `git status --short` before editing; read owning area docs first ([docs/README.md](./docs/README.md), [README.md](./README.md)). Search before adding code or deps; verify factual claims with live output; reconcile background jobs before ending.
- Use `bun` for scripts/packages (never `npm`/`pnpm`/`yarn`) and `rg` for code search. Never run `prettier` outside `apps/raycast` (`bun run format` / `bun fmt` owns formatting elsewhere; `bun run --cwd apps/raycast lint -- --fix` owns Raycast). Quote shell variables, use parameterized SQL, and use `agent-browser` for browser checks / Chrome DevTools MCP for perf traces.
- Before commit/handoff, run `bun run verify [paths...]` (or `bun run verify --full`; ensure `cargo` is on `PATH` when Sonar is selected). Start long local gates once in the background and read their receipt ([docs/quality-system.md#local-checks](./docs/quality-system.md#local-checks), [docs/development.md#quality-checks](./docs/development.md#quality-checks)). Inside package scripts use `bun lint --no-script`.

## Docs, Code & Canon

- Keep `AGENTS.md` principle-level, Markdown prose on single logical lines, and code/config free of comments (Python free of docstrings) except the [static policy carve-outs](./docs/quality-system.md#static-policy).
- Canon: [LORE.md](./LORE.md) (wins on story), [PRODUCT.md](./PRODUCT.md), [DESIGN.md](./DESIGN.md), [VOICE.md](./VOICE.md). `docs/planning/`, `docs/rfcs/`, and `docs/*-brief.md` are non-canonical brainstorms; delete RFCs once shipped. Prefer deleting/merging stale docs.
- **Public copy:** Draft every non-operator string (public web outside `/admin`, mobile, meta/OG, feeds, SSH/CLI, social) with `copywriting-fluncle` BEFORE writing, then pass `canon-reviewer` (Flat Copy Test is blocking). Admin routes and `fluncle admin` follow [copywriting-fluncle/references/voice.md](./packages/skills/copywriting-fluncle/references/voice.md) §5.

## Architecture, Effect, UI, DB & Skills

- **Architecture:** `apps/web` owns APIs and mutations; CLI is a thin HTTP client, Raycast consumes CLI, and publishing stays behind authenticated admin APIs. Before removing Worker response fields, test against the deployed Hermes consumer and keep the fields it needs through the rollout and any in-flight runs. See [docs/development.md#architecture](./docs/development.md#architecture).
- **Effect:** Keep within existing Effect modules unless approved; contracts, mobile, extensions, and client chunks stay Effect-free. See [docs/development.md#effect](./docs/development.md#effect).
- **UI:** Dark-only, cover-led, centered, quiet, fast, music-first; preserve WCAG AA, keyboard access, and reduced motion. See [PRODUCT.md](./PRODUCT.md) and [docs/development.md#ui-components](./docs/development.md#ui-components).
- **Database:** Generate DDL migrations via `bun run --cwd apps/web db:generate` and keep metadata paired; never hand-write DDL (authored data backfills inside a generated migration require an explicit reason comment). Everyday local dev uses per-worktree local libSQL (`apps/web/.dev/`); validate query/vector scale on hosted Turso ([docs/local-database.md](./docs/local-database.md)).
- **Dependencies:** Keep lockfile changes paired, follow the workspace catalog, use `mk-dependency-upgrades`, and read [docs/development.md#dependencies](./docs/development.md#dependencies).
- **Agent Skills:** Source local skills in `packages/skills`; `.agents/skills/<name>` symlinks to `../../packages/skills/<name>`. See [docs/development.md#agent-skills](./docs/development.md#agent-skills).
