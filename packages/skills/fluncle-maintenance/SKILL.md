---
name: fluncle-maintenance
description: "Keep Fluncle's pinned/baked supply chain current: the version-drift sweep over the rave-02 box image (the oven/bun base = bun, node, uv, the fluncle CLI, the Claude Code CLI, yt-dlp, gh, boat.dev) and the GitHub Actions digests. Ships clearly-safe bumps END-TO-END (edit the pin, PR, green CI, merge); a baked pin then self-deploys via the on-box pin-watch timer (rebuild, pre-smoke, swap, auto-rollback). Brakes (reports, never ships) on a major bump or anything touching auth/runtime/model. ALSO owns the dependency VULNERABILITY posture: Dependabot + the blocking bun-audit workflow, the severity policy, the justified --ignore allowlist, and reachability-sequenced fixes. Use when checking version drift, bumping a box pin, judging a base/CLI/Actions bump, merging a safe bump, triaging an advisory or bun-audit finding, or running the maintenance routine. NOT for freshness-only workspace catalog bumps, nor for what the agent token may do (fluncle-hermes-operator)."
---

# Fluncle maintenance

Fluncle's runtime supply chain is **pinned and baked**: the rave-02 box runs a Docker image that pins an `oven/bun` base by digest plus a small toolchain (node, uv, the `fluncle` CLI, the Claude Code CLI, yt-dlp, gh, boat.dev), and CI runs GitHub Actions pinned by digest. Pins do not float — that is deliberate (a reproducible box, a layer-cache bust on every bump) — so they go stale silently. This skill is the **drift sweep** that keeps them current: read each pin, check latest, and either ship a clearly-safe bump **end-to-end** or report the drift and pull the brake. The galaxy should self-maintain — repo AND box.

This file is the doctrine and the decision map. The drift surface (file:line + current pin + a "check latest" one-liner + how to bump) lives in [references/version-inventory.md](references/version-inventory.md); the merge procedure in [references/bump-procedure.md](references/bump-procedure.md); the judgment-gate rules in [references/safety-doctrine.md](references/safety-doctrine.md). The hands-off sweep runs hourly in `.github/workflows/hermes-pin-drift.yml`; The nightly `mk-dependency-upgrades` routine maintains GitHub Actions digests. [automation/](automation/) documents the current wiring.

## What this covers (and what it does not)

**In scope — the pinned/baked runtime supply chain:**

- The **`oven/bun` base image** every sweep runs on (`FROM oven/bun:<ver>-debian@sha256:…` in `docs/agents/hermes/Dockerfile`) — its tag IS the box's **bun** pin, mirrored in `package.json` `packageManager` (every CI workflow reads bun from there). Tag, digest, and `packageManager` move together; `hermes-pin-drift` ships a same-major bump, and a bun major is a brake.
- **node + npm** and **uv** — digest-pinned `COPY --from` sources in the Dockerfile. **MANUAL-watch tier**, like gh and boat.dev: reported, bumped by hand.
- The **`fluncle` CLI** baked into the image (the standalone bun-compiled binary, pinned by release-asset URL — the Bun-runtime commands need it; the `npm -g` thin client runs under node and can't).
- The **Claude Code CLI** baked into the image (`npm -g`). **Report-only here**: the operator's agent layer opens a sync PR that sets the pin together with the managed settings in `docs/agents/hermes/claude-managed-settings.d`, so this skill never edits either.
- **boat.dev CLI** — the render box's transport, pinned to a checksum-verified release binary (the vendor's floating installer tracks whatever it currently ships and ends in an interactive onboard). **MANUAL-watch tier**: never auto-bumped — a bump can move a verb, a flag, or a blocking/non-blocking boundary under the render conductor. Re-verify with `render-conductor.sh --preflight` after any bump or base rebuild.
- The **GitHub Actions** SHA-pins in `.github/workflows/`. The nightly `mk-dependency-upgrades` routine refreshes the digests; pin any stray bare `@vN` tag the same way.

**Out of scope (separate flows — reference, do not duplicate):**

- **The workspace dependency catalog freshness.** The repo's app/package deps live in `package.json` `workspaces.catalog` + each package's deps, governed by the `bunfig.toml` `minimumReleaseAge` (3-day) policy. Bumping those for freshness alone is a different, larger pass with its own gate — not this skill. This skill touches the **runtime pins** (the image + Actions) — and, as the one exception into the app dependency tree, **vulnerability-driven bumps** under the posture section below: when an advisory names a dependency, the triage and the fix ship through this skill's judgment, not the freshness pass.
- **What the agent token may do, or how the box runs.** Those levers are the **`fluncle-hermes-operator`** skill (Worker role guards, secrets, host timers). This skill only keeps the _toolchain versions_ current. The `fluncle-hermes-operator` skill is the reference for the box's run/smoke mechanics that the on-box pin-watch encodes; the maintenance routine does not drive those mechanics.

## The mental model: pins are deliberate, drift is silent, your judgment is the gate

Three facts shape every decision here:

1. **The pins are intentional.** Floating `latest` would make the box non-reproducible and would mean an upstream push silently changes the runtime. So the box pins the whole toolchain. The cost of pinning is that nobody is told when a newer, safer version ships — hence this sweep.
2. **The repo is canonical; the box is a deploy target — and for a baked pin the merge IS the deploy trigger.** Every bump is an edit to a committed file (the `Dockerfile` pin, or a workflow file), reviewed in git, merged once CI is green. For a baked Dockerfile pin, the routine's job ends at the merge: the on-box `fluncle-pin-watch` timer (rave-02) watches `main`, rebuilds the image, pre-smokes it (versions + the role boundary) BEFORE touching the live container, swaps, post-smokes, and **auto-rolls-back on any failure** — Discord-alerting on deploy or rollback. You never hand-edit the running box as the source of truth; the box self-deploys from `main` (`docs/agents/hermes/pin-watch/`). The rebuild, smoke, rollback, and single-flight are the pin-watch script's job, not the routine's.
3. **Automation ships only the deterministic safe set.** A manual deep pass may ship only items classified SHIP by `safety-doctrine.md`; all others are BRAKE items. Red CI stops the merge.

## The drift sweep (what a tick does)

The whole loop, bounded to one pass:

1. **Read every pin** — the inventory's file:line table. Record the current pin for each.
2. **Check latest** — run each inventory "check latest" one-liner. Compute the drift (none / patch / minor / major) per item.
3. **Judge** per [references/safety-doctrine.md](references/safety-doctrine.md). Classify each drifted item as **SHIP** (clearly safe — take it end-to-end) or **BRAKE** (risky — report, never ship).
4. **For the SHIP items — carry them all the way:**
   1. Edit each safe pin on a branch, run the local gate, open ONE PR (the auditable artifact + the CI gate).
   2. **Wait for the PR's CI to go green** (the deploy-gate + gitleaks + the Cloudflare build). A **red** check → do NOT merge; drop those items back to a report and leave the PR for a human.
   3. **Queue the merge** on the green PR (squash, `--auto`); the `hyperspeed-ci` reviewer approves and auto-merge lands it. That is the routine's delivery.
   4. **If the merged change includes a baked Dockerfile pin** (a `fluncle`/yt-dlp/bun bump, or a merged Claude Code sync PR): the merge IS the deploy trigger — the routine does nothing further. The on-box `fluncle-pin-watch` timer (rave-02) detects the new pin on `main`, rebuilds the image, pre-smokes it (versions, a publish-class command refused `forbidden`) BEFORE touching the live container, swaps, post-smokes, and **auto-rolls-back on any failure**, Discord-alerting on deploy or rollback. (`docs/agents/hermes/pin-watch/`.)
   5. Fully-repo-side edits (Action SHA-pins, `package.json`, workflows) ship on the merge alone — no box step.
5. **For the BRAKE items** — report the drift, the reason, and the bump-procedure pointer, so the operator decides and ships it themselves.
6. **Stop.** One bounded pass per tick.

## Dependency vulnerability posture (the two feeds)

This skill owns the standing policy for dependency vulnerabilities — the counterpart to the drift sweep: drift is silent staleness, an advisory is a named reason to move.

**The feeds, and who reads them.** Two complementary feeds cover the whole surface: **Dependabot** (GitHub-native, watches the manifests it can parse, alerts on the default branch) and the **blocking `dependency-audit.yml` workflow** (`bun audit` over `bun.lock`, so it sees the transitive surface Dependabot cannot parse; runs on PRs, main pushes, and weekly). Neither feed pages anyone: they are READ on every maintenance pass — a pass begins by checking both — and the weekly scheduled run plus Dependabot's alert badge are the between-pass backstop. A pass that finds new advisories triages them then and there.

**Dependabot watches supported manifests, including `apps/sonar/Cargo.lock` and `.deepsec/pnpm-lock.yaml`.** `bun.lock` is covered by the Bun audit workflow. The pnpm project holds local scanner tooling outside the Bun workspace. By the ladder below that is tier 2, local-only tooling — the alert inventory keeps each manifest and ecosystem visible. A pass drains it rather than letting it accumulate: run `corepack pnpm update <pkg> --depth Infinity` inside `.deepsec/` (corepack matches the `packageManager` pin; bump that pin to the latest of its own major in the same pass) and re-read the resolved versions in the lockfile against the advisory's patched floor. Where an upstream **exact** pin blocks the bump — `deepsec` pins `@earendil-works/pi-coding-agent` exact and that package pins `cross-spawn` and `minimatch` exact, so no range update reaches them — the §3 transitive fork applies within the pinned major, keyed to the pinning parent (`"@earendil-works/pi-coding-agent>cross-spawn"`) so no sibling chain on a different major is dragged along; drop the entry once upstream floats the pin. Where neither a bump nor a scoped override is possible, record the alert here as accepted with its reason — the dismissal itself is a GitHub security-tab action and stays the operator's.

**Accepted scanner finding:** Dependabot #89 (`GHSA-mrhx-c7xc-m3w5`) retains Zod 3.24.4 through `@vercel/sandbox@1.10.2`, the newest 1.x release, which pins it exactly. All scanner Zod 4 copies resolve to patched 4.6.7. No patched Zod 3 release exists; overriding to Zod 4 crosses the sandbox dependency contract, and adopting a newer sandbox major requires a separate compatibility review. This is tier 2 local-only tooling outside the application workspace. Retire this acceptance when sandbox accepts patched Zod or a patched Zod 3 release replaces the affected copy. Any GitHub dismissal remains the operator’s action.

**Accepted scanner finding:** the tar and minimatch alerts on `.deepsec/pnpm-lock.yaml` (Dependabot #109, #119, #120–#128 and #130–#139) need tar 8 and minimatch 11.0.1 or later, but `deepsec@2.3.16` declares `tar ^7.5.20` and `minimatch ^10.0.0`. Its `dist/cli.mjs` also bundles its own tar 7.5.20 and minimatch 10.2.5, so the CLI runs those copies whatever the lockfile resolves, and an override cannot reach them. This is tier 2 local-only tooling: it scans this repository's own files on an operator's machine and never runs in the application. Upstream tracks the fix in vercel-labs/deepsec#221. Retire this acceptance when a deepsec release ships tar 8 and minimatch 11.0.1 or later; bump `.deepsec` to that release in the same pass.

**Accepted runtime finding:** Dependabot #103, #104 and #105 flag `rustls 0.22.4` in `apps/sonar/Cargo.lock`, reached only through the vendored `libsql 0.9.30` sync client (`hyper-rustls 0.25` on hyper 0.14). None applies to that copy: #103 is certificate compression and #105 is the hybrid post-quantum key exchange, and rustls 0.22 implements neither. #104 leaks secrets only when a custom `ClientSessionStore` Debug-formats session values, and that chain uses rustls's built-in store. Sonar's own TLS (axum-server, reqwest) already runs patched rustls 0.23.46. Retire this acceptance when the vendored libsql moves to hyper 1 and rustls 0.23 or later.

**The severity policy — reachability first, severity second.** Sequence findings by where the vulnerable code EXECUTES, not by advisory count:

1. **Reachable on the deploy runner or the Worker runtime path** (anything `vite`/`wrangler`/`@tanstack/react-start`/the build chain pulls in): a high/critical fix ships promptly through a SHIP-classified bump, and MAY jump the 3-day `minimumReleaseAge` quarantine — the quarantine guards against fresh-release supply-chain attacks, and a targeted advisory fix is the opposite trade; still prefer the oldest release that carries the fix.
2. **Local-only tooling** (lint, editor, docs, Raycast, Expo dev chains): rides the normal cadence; the quarantine holds.
3. **Prefer bumping the direct parent** over pinning a transitive; a `resolutions`/`overrides` pin is a fork of someone else's tree, so record its removal condition beside it in `package.json` `"// overrides"`.
4. **Reviewed fixes.** The nightly `mk-dependency-upgrades` routine reads open Dependabot alerts and owns dependency PRs, including Cargo. Dependabot alerts remain enabled and its automated security PRs stay off. Every vulnerability-driven bump follows the SHIP/BRAKE judgment and the normal Hyperspeed review and green-CI merge path.

**The `--ignore` allowlist.** The allowlist lives in the root `audit` script (`package.json`), so local runs and CI report the same residual set. An entry is admitted only with a justification recorded here, and every pass re-checks that the justification still holds (an upstream fix retires the entry). The current entries:

- `GHSA-w3rx-r6r6-pgpr` + `GHSA-5p2g-fcmc-qvqq` (image-size, DoS via infinite loops in the ICNS and JXL/HEIF parsers): **the fix exists only on the 2.x line** (`first_patched_version: 2.0.3`), while the tree locks `image-size@1.x` through `metro@0.84.4` (`^1.0.2`) — and an override to 2.x breaks Metro, which calls the 1.x API. `metro@0.84.5` drops image-size entirely, so the entries retire when every parent resolves Metro 0.84.5 or newer (an Expo 56 patch pulling it in, or Expo 57 / RN 0.87). Unreachable meanwhile: it arrives only through the mobile build chain and parses the app's own bundled assets, never untrusted input.
- `GHSA-86w9-cpqp-85rv` (node-forge, RSA PKCS#1 v1.5 signature verification accepts extra nested DigestAlgorithm elements): **no patched version exists** — `first_patched_version: null` against `<= 1.4.0`, and 1.4.0 is the newest published release. Unreachable besides: node-forge arrives only through `@expo/cli` → `@expo/code-signing-certificates`, Expo's local dev and build tooling, and the mobile app configures no `expo-updates` code signing, so nothing verifies an untrusted signature with it. Drop the entry when upstream publishes a fixed release.
- `GHSA-vfj7-8cjw-p6xm` (braces, stack-exhaustion DoS through deeply nested brace patterns): **no patched version exists** — `first_patched_version: null` against `<= 3.0.3`, and 3.0.3 is the newest published release, so no parent bump and no override can reach a fix. Unreachable besides: braces arrives only through `micromatch` and `chokidar` inside build and dev tooling (`fumadocs-mdx`, the TanStack router plugin, Tailwind, shadcn, Metro), where it expands glob patterns the repo's own config supplies, never untrusted input; nothing in the Worker runtime imports it. Drop the entry when upstream publishes a fixed release.
- `GHSA-mrhx-c7xc-m3w5` (Zod, memory exhaustion while validating oversized constrained collections): **no patched 3.x release exists**. Only Zod 3.25.76 remains affected, through `@expo/cli` and Shadcn development tooling; neither is imported by production application code. The newest mature in-range tool releases still require Zod 3. All Zod 4 copies resolve to patched 4.6.7, including the scoped Cloudflare config and Remotion Studio overrides. Drop the ignore and this entry when both tooling consumers accept patched Zod, or when a patched 3.x release becomes mature and replaces the affected copies.
- `GHSA-fc5q-39xc-vjpf` (picomatch, ReDoS through single-branch repeated extglobs): **no patched version exists**: `first_patched_version: null` against `<= 4.0.7`, and 4.0.7 is the newest published release. Unreachable besides: picomatch arrives only through build and dev tooling (Vite, the TanStack Start plugin, Vitest, fumadocs-mdx, tinyglobby, unplugin, the Expo CLI and Metro config, dotenvx, and anymatch/readdirp file watchers), where it matches glob patterns the repo's own config supplies, never untrusted input; nothing in the Worker runtime imports it. Drop the entry when upstream publishes a fixed release.

- `GHSA-qr28-fpjm-wq7f` (decode-uri-component, CPU exhaustion from quadratic decoding of long percent-encoded runs): Expo Router 56 requires query-string 7, whose newest release requires decode-uri-component 0.2; the fixed 0.5.1 is ESM-only and its CommonJS consumer receives a namespace instead of a callable function in Metro, Node, and Bun. Query-string 9 accepts the fixed decoder but is ESM-only and outside Expo Router’s dependency range. Expo Router’s main incoming-link parser uses URLSearchParams, but its bundled React Navigation parser uses query-string: a crafted URL supplied to that parser could stall the app or any server using that parser. The mobile app accepts external deep links; actual reachability of the vulnerable parser from its configured routes is unverified. Drop the ignore when a mature Expo-compatible dependency path uses a fixed decoder without breaking URL parsing.

**The audit BLOCKS (and what that costs).** `dependency-audit.yml` reports the JSON severity table, then gates on `bun run audit` — the invocation that carries the policy, because `bun audit --json` silently discards `--audit-level` and `--ignore`. A non-allowlisted high therefore reddens the check rather than merely noting it, and **advisory drift can redden `main` with no code change at all**: a fresh advisory against an already-locked dependency fails the next run. That is the intended cost of the gate; the response is to drain the finding through this skill's severity policy, never to loosen the gate. Whether the check is additionally REQUIRED in branch protection stays the operator's toggle, and remains separate from the workflow's own exit code.

## Safety doctrine

Anything not explicitly classified SHIP is BRAKE. See `references/safety-doctrine.md` for the decision table.

Keep topology, secrets, and local paths out of committed maintenance files.

## Cadence

**On every `fluncle` release + hourly, in CI.** `hermes-pin-drift.yml` runs the moment a `fluncle` release publishes (a `workflow_run` on the published `Releases` workflow, so the box tracks first-party bumps within minutes) and hourly as the backstop for the external pins (the nightly dependency routine owns Action-digest updates). Each tick is a cheap no-op when nothing drifted or the open pin-drift PR already carries the same bumps; a stale or conflicting pin-drift PR is superseded. The mechanism is the pin-drift CI workflow plus the nightly dependency routine (see [automation/](automation/)); a manual run is just "follow the sweep above," or run this skill by hand for a judgment-heavy pass.

## Source priority

Read top-down; earlier sources override on conflict.

1. The user's current brief.
2. **This skill and its references** — the doctrine, the inventory, the safety rules, the bump-and-ship procedure.
3. `docs/agents/hermes/Dockerfile` and `docs/agents/hermes/pin-watch/` — the pins of record and the on-box self-deploy mechanism. The Dockerfile is the source of truth for what is pinned; if a line number in the inventory has drifted, the pin's command or config key still locates it.
4. **The `fluncle-hermes-operator` skill** — for the box rebuild/redeploy/smoke-test mechanics that the on-box pin-watch encodes.
5. `AGENTS.md` — the repo's quality-check + git + skill conventions.
