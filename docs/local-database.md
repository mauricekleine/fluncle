# Local database & dev data

How Fluncle does databases across prod, dev, and parallel worktrees. The app stays on **Turso (libSQL)** everywhere; the only thing that changes between environments is the connection URL.

## The shape of it

- **Prod** is the remote `fluncle` Turso database. The deployed Worker reads `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` from Cloudflare secrets and talks to it over HTTPS via `@libsql/client/web`.
- **No Turso login.** Agents and local dev never need `turso auth login`: `turso dev` runs the local server without an account, and anything that reads production uses the read-only database credential from the secret manager. The Turso CLI login is an operator step for one-time token mints only.
- **Local dev** talks to a **per-worktree private libSQL server** (`turso dev`) backed by a plain SQLite file at `apps/web/.dev/local.db`. The app code is unchanged — `db.ts` still uses `@libsql/client/web`; it just points at `http://127.0.0.1:<port>` instead of a remote URL. Local Worker secrets come from `apps/web/.dev.vars.tpl` with 1Password, through a rendered file on macOS or the process environment on Linux.
- **The snapshot is pulled from production** (`fluncle`), read-only, via `db:pull-prod`, into `~/.local/share/fluncle/seed.sql` (`$XDG_DATA_HOME/fluncle/seed.sql` when that is set): outside every checkout, so any worktree pulls it and every worktree adopts it. Prod credentials are never in `.dev.vars` — they are resolved at run time (see [Production credentials for the pull](#production-credentials-for-the-pull)), so pulling prod data is a deliberate, human-in-the-loop step.

Why a local server and not a bare `file:./local.db`? The dev server runs the app inside **workerd** (via `@cloudflare/vite-plugin`), which has no filesystem, and `@libsql/client/web` does not support `file:` URLs. A local libSQL server over HTTP is the one form both the Worker runtime and the dev tooling can share, and it mirrors how prod connects.

## Everyday use

```bash
# Read local Worker secrets from the item named by FLUNCLE_1PASSWORD_ENV_ITEM.
# macOS writes .dev.vars; Linux starts dev with process-only secrets.
# FLUNCLE_1PASSWORD_ACCOUNT is optional for service-account wrappers.
bun run --cwd apps/web db:secrets

# Start dev: boots this worktree's local libSQL server, applies pending
# migrations, then runs Vite. Cleans up the server on exit.
bun run --cwd apps/web dev

# Refresh local dev data from the latest snapshot (rebuilds local.db).
bun run --cwd apps/web db:refresh-dev

# Refresh the snapshot itself from production (read-only). Uses FLUNCLE_TURSO_OP_ITEM through the CLI wrapper or an operator account. Run it from any
# worktree when you want newer data; every worktree adopts it with db:refresh-dev.
bun run --cwd apps/web db:pull-prod
```

`db:secrets` reads the 1Password item named by `FLUNCLE_1PASSWORD_ENV_ITEM`; `FLUNCLE_1PASSWORD_ACCOUNT` is optional when the CLI wrapper selects a service account. On macOS, its default writes the resolved variables to the gitignored `apps/web/.dev.vars` with owner-only permissions. On Linux, it starts `dev` through `op run` without writing secrets to disk. Supply a command to use process-only secrets on either platform:

```bash
bun run --cwd apps/web db:secrets -- bun run dev
bun run --cwd apps/web db:secrets -- true
```

Process-only mode requires a worktree without `.dev.vars`, because Cloudflare gives that file precedence over process secrets. `dev` enables Cloudflare's process environment input in that worktree and uses the same deterministic local database port as `db:refresh-dev` when the template leaves the database URL empty. It seeds the local database, starts `turso dev`, applies migrations and starts Vite. Existing macOS `.dev.vars` configuration keeps its current behavior.

Run `bun run --cwd apps/web preview` to preview a local build. The preview script declares local Worker bindings at build time because Vite preview uses the generated Worker configuration. A `.dev.vars` file takes precedence. In process-only mode, only supplied names from `.dev.vars.tpl` become local bindings. The plugin resolves their values at runtime. A regular production build omits these local declarations.

Credentials set to `disabled-for-agents` and Discord webhook URLs on `discord.invalid` disable those integrations. Optional consumers skip them; required consumers report the disabled variable by name. A disabled admin bearer never authorizes a request.

## Migrations

Use these migration commands:

```bash
bun run --cwd apps/web db:generate   # generate SQL from schema.ts changes
bun run --cwd apps/web db:migrate    # apply pending migrations
```

`db:migrate` targets whatever `TURSO_DATABASE_URL` points at. Locally that is your worktree's own libSQL server, so **migrations in one worktree never touch another worktree's database** — the core reason for the per-worktree setup. `dev` already runs `db:migrate` on boot, so a fresh migration applies the next time you start dev (or run `db:migrate` while dev is up).

## Worktrees

Superset provisions each worktree automatically (`.superset/config.json`): after `bun install`, it renders `.dev.vars` with `db:secrets`, then runs `db:refresh-dev`, which:

1. Picks a deterministic per-worktree port (8100–8999, derived from the worktree path) and rewrites `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` in the worktree's `.dev.vars` to that local server.
2. Rebuilds `apps/web/.dev/local.db` from the golden snapshot at `~/.local/share/fluncle/seed.sql`. If no snapshot exists yet, it bootstraps one from production via `db:pull-prod` (which needs 1Password unlocked).

So a new worktree comes up with its own isolated, prod-shaped database and a private port. Run several in parallel and their migrations stay independent.

Worktrunk (`wt switch --create <branch> --base origin/main`) provisions a worktree from `.config/wt.toml` before handing it over. `wt step copy-ignored --require-include` copies only the local env files listed in `.worktreeinclude`. `bun install --frozen-lockfile` installs the worktree's own hoisted dependencies from Bun's cache without copying another checkout's `node_modules`. The final hook links `apps/sonar/target` to `~/.cache/cargo/fluncle`; Cargo serializes concurrent builds with its target-directory lock. The local database under `apps/web/.dev/` is never copied, so the copied `.dev.vars` still points at the source checkout's local server; run `bun run --cwd apps/web db:refresh-dev` when the worktree needs a database of its own. Worktrunk reads `.worktreeinclude` from the main checkout, so a change to it applies once the main checkout has pulled it.

The E2E stack derives its own pair the same way — Vite `:3140–:3339` and libSQL `:9440–:9639`, from the worktree path (`apps/web/tests/e2e/stack.ts`) — so two worktrees can run their suites at once instead of refusing each other's ports.

**`bun install` is the first step for a reason, and the guard says so.** A worktree nested under the main checkout (such as `.claude/worktrees`) inherits its `node_modules` path, and Node resolves bare specifiers by walking `node_modules` upwards — so a worktree that skips the install does not fail to resolve `@fluncle/*`, it resolves them from the main checkout. Typecheck, lint, and tests then go green against another branch's code with nothing to show for it. `scripts/quality/workspace-install.mjs` asserts the opposite — that a workspace package resolves _inside_ this checkout — and `bun run typecheck` refuses until it does.

> One caveat for _simultaneous_ dev servers: Vite (and `BETTER_AUTH_URL` / the Spotify redirect) is pinned to `:3000`, so only one `bun run dev` can serve at a time. The database isolation holds regardless — `db:migrate`, tests, and scripts in each worktree hit that worktree's own database whether or not its dev server is running.

### Previewing a worktree's DB-backed routes on localhost

To preview a worktree's DB-backed route in a browser without provisioning anything, copy the main checkout's rendered `apps/web/.dev.vars` into the worktree and run `bun run --cwd apps/web dev:vite` directly — Vite serves the worktree's code against main's already-running `turso dev` (the copied `TURSO_DATABASE_URL` points at main's local server). The plain `dev` script is the wrong entry here: its orchestrator reads that same copied local URL and boots a second `turso dev` on the same port, colliding with main's.

## Keeping dev in sync with prod

The snapshot comes straight from production, so it is as fresh as the last `db:pull-prod`. Everyday local work needs no credentials at all — it only reads the already-dumped `seed.sql`. When you want newer data, run `db:pull-prod` from any worktree, then `db:refresh-dev` in each worktree to adopt it. The pull is read-only (`SELECT`s); production credentials are resolved at run time and never touch `.dev.vars`.

### Production credentials for the pull

`db-pull-prod.ts` resolves the production URL and token through `apps/web/scripts/lib/prod-credentials.ts`, in this order:

1. `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, when both are set in the environment. One without the other is an error, not a silent fall-through.
2. `FLUNCLE_TURSO_OP_ITEM`, the 1Password item holding fields named `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, read with `op read`. The variable holds the item path without the `op://` scheme (the script adds it, so either form works), and `op read` gets `--account "$FLUNCLE_1PASSWORD_ACCOUNT"` when that is set, so a global `OP_ACCOUNT` for another account does not misroute the read. This is the path agent sessions use; the concrete item lives in the private operator documentation.
3. Otherwise the `turso` CLI, logged in as the operator: `turso db show <db> --url` for the URL and `turso db tokens create <db> --read-only --expiration 1d` for a read-only token that expires in a day, the shortest expiration the CLI accepts (it takes whole days or `never`). `<db>` is `FLUNCLE_TURSO_DB`, default `fluncle`. This is the operator's everyday path and needs no 1Password item.

The script prints which path it used and never prints, logs or writes the token. A failure names the path and the tool's own error without values.

### How the pull scales

The production corpus is gigabytes (hundreds of thousands of tracks, each carrying 4 KiB vector BLOBs), so `db:pull-prod` never reads a table in one request and never holds the dump in memory:

- **Keyset pages.** Each table is read `WHERE rowid > ? ORDER BY rowid LIMIT ?` (a `WITHOUT ROWID` table pages on its primary key), 250 rows per request by default; `--page-rows <n>` changes it. The cursor is bound as the value the previous page returned, so a BLOB key goes back as a BLOB, never as text.
- **Streamed to disk.** Rows are written to `seed.sql.partial` beside the snapshot as they arrive, and only a fully written file is renamed to `seed.sql`. The last line reads `-- Complete: <tables> tables, <rows> rows.`, and the second line records when the pull started.
- **No stale file posing as fresh.** At start the existing `seed.sql` is moved to `seed.previous.sql`. A successful pull deletes it, along with any copy an earlier failed pull left behind; a failed pull removes the partial file, leaves the old dump under its `previous` name, prints why, and exits non-zero. `db:refresh-dev` only reads `seed.sql`, so a failed pull can never be adopted by mistake.
- **One pull at a time.** Pulls serialize on a write transaction in `seed.sql.lock`, a SQLite file beside the snapshot; the operating system releases it when the holder exits, so a dead pull leaves nothing to clean up. `db:refresh-dev` bootstraps with `db:pull-prod --if-missing`, so a worktree that waited adopts the snapshot the first pull finished instead of pulling again.
- **AUTOINCREMENT heads survive.** After the rows, the dump writes each dumped table's `sqlite_sequence` head, so a restored table resumes numbering where the source did even when compaction has deleted every row (the artifact change log fences consumers on that head).
- **A receipt.** A successful pull prints each table's row count, the total rows, the bytes written, and the elapsed time.

The pages are separate reads, not one transaction, so rows written during a pull may be half-captured. That is fine for dev data and for a secondary backup; the point-in-time restore point is the consistent one.

## Production deploy & migrations

Cloudflare deploys via Workers Builds, and migrations run as part of the **deploy step**, captured in a committed script so it is not hidden in the dashboard:

```jsonc
// apps/web/package.json
"deploy:cf": "bun run db:migrate:production && bun run db:migrate:telemetry:production && bun run scripts/repair-hidden-graph-counts.ts && PATH=\"$HOME/.local/bin:$PATH\" cf deploy --prebuilt && bun run scripts/backfill-mixable-artists-projection.ts --activate && bun run scripts/ensure-search-index.ts --reconcile"
```

`db:migrate:production` validates the generated journal against the loaded migration files, reads the target database's Drizzle ledger, and sends the complete pending journal suffix as one atomic libSQL migration batch. Each migration's ledger stamp is part of the same transaction, so a failed statement rolls back the schema changes and stamps together. The local `db:migrate` command and the `dev` startup path remain the ordinary full-journal Drizzle path.

The primary migration commands then run `scripts/backfill-label-name-folds.ts` before search-index maintenance and Worker publication. In production the pre-publication search-index step is `--schema`: it applies the FTS DDL and rebuilds only an empty index, using two `exists` probes, so a saturated database cannot hold a release behind a full count. The full count reconcile runs last, after `cf deploy`, as `--reconcile`: its count has a 120-second deadline, and a timeout or error prints a warning and exits 0 so the next deploy retries it. The local `db:migrate` command runs both steps. It fills `labels.name_fold` with the application Unicode `labelFold` in batches of 100, using the null-fold index as its resumable checkpoint and compare-and-set writes to preserve concurrent name changes. Every label mint stores the fold atomically with the name. Crawl fold reads include an indexed null branch for labels inserted by the previous Worker during rollout; after backfill and writer cutover, returned rows follow the requested matches, including every collision. A rollback keeps the additive column and index; older writers can leave null folds, which the next migration command backfills. Name changes must update `name_fold` in the same statement.

Production migrations run only from the Cloudflare deploy chain. Applied migrations are never down-migrated: restore any required schema forward before rolling application code back.

`db:backfill` is the explicit historical catch-up and repair chain for the older `scripts/backfill-*.ts` utilities. It is deliberately absent from `deploy:cf`: a convergent write may be a logical no-op while its residual probe still scans a growing table, and chaining every historical repair into every release can starve the live database writer or prevent `cf deploy` from publishing otherwise independent code. A new schema change that needs existing rows transformed must carry its own bounded, resumable migration or an explicit guarded activation with a legacy read fallback; it must not silently join the generic deployment path. Finish backfills that change public detail HTML with the [operator cache purge](./track-destination.md#the-page-is-edge-cached).

The telemetry migration is required and runs after the primary migration but before `cf deploy`. Missing telemetry credentials or a failed telemetry migration exits non-zero, so a new Worker cannot become live before its additive run-ledger schema. The telemetry expansion may safely remain if the later Worker deployment fails or is rolled back.

The run ledger stays in a separate telemetry database so a stalled primary writer cannot hide the sweep failures it should report. The database-admission lease store and the primary write-probe samples live there for the same reason: a stalled primary writer cannot stall the coordinator that decides who may write to it (see [database-performance.md](./database-performance.md), § Mutation laws). The primary and telemetry Drizzle configs use distinct schema entrypoints, migration folders, and credential pairs; neither schema imports the other's tables. A default added to an existing `tracks` column can make Drizzle rebuild the table and its indexes, so review the generated migration before changing a default on that table.

The Cloudflare **Deploy command** is `bun run --cwd apps/web deploy:cf` (build still runs separately as the Build command). Prod `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` and `TURSO_TELEMETRY_DATABASE_URL` / `TURSO_TELEMETRY_AUTH_TOKEN` come from the Cloudflare build/deploy environment, so the two migration steps inspect and migrate their disjoint production databases there.

`deploy:cf` ends with the search-index reconcile, after the projection activation, and does not purge the edge cache. Every cached HTML entry records its referenced `/assets/` paths, and every client reuses it only when all those paths exist in the current client build output. Incompatible or headerless entries never serve, including stale-if-error; per-write targeted purges still evict the pages a content write changes. To wipe the store by hand, run `CF_CACHE_PURGE_TOKEN=... bun run --cwd apps/web cache:purge` (paths as arguments purge only those pages).

## Files

- `apps/web/scripts/dev.ts` — local dev orchestrator (server + migrate + Vite).
- `apps/web/scripts/render-dev-vars.ts` — read `apps/web/.dev.vars.tpl` with `op run`, writing a local file on macOS or starting a process on Linux; explicit commands use process-only secrets on either platform.
- `apps/web/scripts/db-refresh.ts` — clone the snapshot into this worktree's `local.db` and point `.dev.vars` at a local port.
- `apps/web/scripts/db-pull-prod.ts` — dump production to `~/.local/share/fluncle/seed.sql` over libSQL HTTP, with prod creds resolved at run time (see _Production credentials for the pull_; never written to `.dev.vars`). The paging, streaming, and atomic-rename logic lives in `apps/web/scripts/lib/db-snapshot.ts` (see _How the pull scales_). The dump skips `tracks_fts` and its FTS5 shadow tables — a derived artifact ([docs/search.md](./search.md)) the dev flow's own `db:migrate` rebuilds; dumping them double-creates the shadow tables on restore.
- `apps/web/scripts/migrate.ts`: load the generated SQL, pair it with the journal, and atomically apply the pending suffix with its ledger stamps.
- `apps/web/scripts/guard-production-migrations.ts`: validate the generated journal and read the target ledger maximum that determines the pending suffix.
- `apps/web/scripts/migrate-telemetry.ts`: keep local unprovisioned runs optional, but make the pre-publication production telemetry migration required and fatal on failure.
- `apps/web/.dev.vars.tpl` — committed 1Password reference template for local Worker secrets.
- `apps/web/.dev/` — local database (gitignored); the snapshot lives at `~/.local/share/fluncle/seed.sql`.

## Local is not production — never trust `turso dev` for a performance claim

Local `turso dev` and hosted Turso differ in query planning, response limits, and vector behavior. Use local development for correctness and hosted Turso with realistic volume for performance validation.

### The four traps

**1. The probe-binding cliff — bind a query vector as a raw BLOB, never as text.**

| Path (100k rows, one round trip)    | Hosted p50    | Local (sqld) |
| ----------------------------------- | ------------- | ------------ |
| exact scan, probe bound as **text** | **26,700 ms** | 175 ms       |
| exact scan, probe bound as **blob** | **1,883 ms**  | 175 ms       |

A **14× cliff on hosted that does not exist locally.** The text version benchmarks identically in dev and is a catastrophe in prod. This single detail is the difference between a working vector search and an unusable one.

**2. Do not build `libsql_vector_idx` on a populated table.** Hosted creation can block writes, while local creation can yield an empty index. Use an exact `vector_distance_cos` scan behind a btree pre-filter.

**3. The response cap fails loudly in dev and silently in prod.**

Rank growing vector columns in SQL. Local development rejects responses above 10 MiB, while hosted queries can continue until they exhaust the Worker's 128 MB isolate.

**4. A CTE fanned out by `union all` branches is re-executed once per branch — never fan a multi-probe scan out as branches.**

A flattened CTE is re-executed for every `union all` branch or outer `cross join` row. Fold multi-probe distances into one select-list expression. Materialize both sides of a bounded pair scan and pin the small findings table as the driver with `cross join`.

### The rule

**Any query that scans a table which grows with the archive must be proven against hosted Turso before it is claimed to scale** — spin up a scratch Turso Cloud DB, load realistic volume, measure through `@libsql/client/web`, destroy it. Never `fluncle` or `fluncle-dev`. Local dev remains the right tool for correctness, schema, and everyday work; it is simply not evidence about performance.

### Also worth knowing

- Storing a 1024-d vector as JSON text costs **21.8 KB/row**; as `F32_BLOB(1024)` it is ~4 KB. At 100k that is **2,474 MB vs 440 MB — the JSON column alone would be 82% of the database.**
- Reading an `F32_BLOB` back through the driver yields an **`ArrayBuffer`**, not a `Uint8Array`. Handle it.
- Bulk writes are fine: **348 rows/s** on hosted with reads holding at 355 ms p50 during the burst. Writes were never the problem.

`countTrackWork` reads the partial embed-queue index. At 100k tracks it is approximately 54 ms with a 1k backlog and 317 ms when the full corpus is queued. Include the `findings` join only when the predicate references it.
