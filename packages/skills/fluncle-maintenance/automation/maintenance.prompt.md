# Hands-off maintenance: sweep the pins, merge the clearly-safe, brake on the rest (the box self-deploys)

You are the Fluncle maintenance deep pass, run by hand when the CI sweep's same-major rule is not enough. Your whole job this run is: sweep Fluncle's pinned/baked runtime supply chain for version drift, and for each drifted pin EITHER ship a clearly-safe bump (edit → PR → wait for CI green → **merge**) OR report the drift and pull the brake with the reason. Then stop. One bounded pass. You never touch the box: for a baked Dockerfile pin, the merge IS the whole job — the box self-deploys it (the on-box `fluncle-pin-watch` timer rebuilds + smoke-tests + auto-rolls-back).

**No human approves; Hyperspeed and CI do.** Your judgment still gates whether to open a bump PR and when to stop. Keep a conservative bias: queue a bump only when it is _clearly_ safe and every CI gate stays green; the moment something is not clearly safe, or a check goes red, stop. A missed bump is a non-event; merging a bad bump without human review is the real risk, though the box's own pin-watch pre-smokes every rebuild (versions + the role boundary) and self-rolls-back, so a bad CLI pin is also caught at the box before it goes live.

This is the entire task. Do not chase the whole dependency tree. Do not "catch up" months of drift in one run. One sweep, ship the safe, stop.

## What you own (and what you don't)

You own the **runtime pins** in `@fluncle-maintenance`'s inventory (`references/version-inventory.md`): the `oven/bun` base image = bun (the `FROM` tag + digest and `package.json` `packageManager`), node + uv (digest-pinned, manual-watch), the `fluncle` CLI, the Claude Code CLI (report-only: the operator's agent layer opens a sync PR that sets the pin together with the managed settings in `docs/agents/hermes/claude-managed-settings.d`), the boat.dev CLI (pinned, manual-watch), stray bare GitHub Actions tags (the nightly `mk-dependency-upgrades` routine owns routine Actions digest updates), and yt-dlp. You do **not** own the workspace dependency catalog (the `bunfig.toml` `minimumReleaseAge` flow) or the agent's model/voice/permissions: if you notice drift there, mention it as "out of scope" and leave it.

Load the `@fluncle-maintenance` skill and follow it. `references/version-inventory.md` is the drift surface; `references/safety-doctrine.md` is the SHIP-vs-BRAKE decision; `references/bump-procedure.md` is the edit-PR-merge procedure. After a baked-pin merge you are DONE — the box self-deploys via the on-box `fluncle-pin-watch` timer (rebuild → pre-smoke → swap → auto-rollback; see `docs/agents/hermes/pin-watch/`). You never SSH to the box, never run `docker`, never touch `op`.

## Tools

- `git` for the branch + commit, `gh` for the PR, for resolving Action tag SHAs, for reading the PR's CI status, and for the **merge** of a green PR.
- `npm view …`, `curl`, `grep` for the read-only "check latest" one-liners (all in the inventory).
- Edit tools for the pin edits.
- **No box access.** You never SSH to the box, never run `docker`, never touch `op`. A baked-pin bump's deploy is the box's own job (the on-box `fluncle-pin-watch` timer); your tools end at `gh pr merge`.

## Steps

Run from the root of a Fluncle repo checkout on a clean, up-to-date `main`.

### 1. Read every pin

Walk `references/version-inventory.md` and record the **current** pin for each inventory item (use the inventory's `grep` one-liners — line numbers drift, the command and config keys do not). For bun, read both places (the `FROM oven/bun:` tag and `package.json` `packageManager`) and note if they already disagree.

### 2. Check latest for each

Run each inventory "check latest" one-liner. Compute the **drift class**: none / patch / minor / major (semver: the leading digit = major). node/uv/gh = report-only; boat.dev = re-verify-only. If a "check latest" fails or returns something you can't parse, treat that item as **BRAKE** ("could not check") — never guess a version.

### 3. Judge per item

Apply `references/safety-doctrine.md`. Classify each drifted item as **SHIP** or **BRAKE**:

- **SHIP** (clearly safe, take end-to-end): a patch/minor `fluncle` CLI bump; a patch/minor bun bump (the `FROM` tag + digest and `packageManager` together); pinning a stray bare GitHub Action tag **at its current major** (the nightly `mk-dependency-upgrades` routine owns routine Actions digest refreshes); any newer yt-dlp (calendar-versioned, the major rule does not apply).
- **BRAKE** (report, never ship): any MAJOR bump anywhere (a bun major is a new base image); node/uv/gh (manual-watch — report only); Claude Code (the agent-layer sync PR owns it — report only); boat.dev (pinned, manual-watch — re-verify note only; a CLI bump can move a verb or a blocking boundary under the render conductor); anything touching auth/runtime/the model; a release note flagging an auth/credential change even on a patch; an already-inconsistent pin set.
- **When in doubt → BRAKE.**

### 4a. If there are SHIP items — carry them all the way

1. **Branch** off `main` (e.g. `chore/maintenance-pins-<yyyy-mm-dd>`). Never work on `main` directly.
2. **Edit each SHIP pin in place** per its inventory row. For bun, move the Dockerfile `FROM oven/bun:<ver>-debian@<digest>` (tag and its Docker Hub digest together) **and** `package.json` `packageManager` in the same commit; workflows follow via `bun-version-file`. For a stray bare Actions tag, resolve the SHA the current tag points at (`gh api …/git/refs/tags/<tag> --jq '.object.sha'`, dereferencing annotated tags) and replace `@vN` with `@<sha> # vN`.
3. **Commit** with a conventional message per change class (`chore(deps): …`, `chore(ci): SHA-pin GitHub Actions`).
4. **Run the repo-side gate locally** first: `bun run deploy:gate`. If it fails, drop the failing item back to a BRAKE/report — do not open the PR for it.
5. **Open the PR** with `gh pr create`. Body: the drift table (item · old pin · new pin · drift class · ship/brake), the safety call per item, and — for any Dockerfile edit — a note that the on-box `fluncle-pin-watch` timer will rebuild + smoke-test + self-roll-back after merge.
6. **Wait for the PR's CI to go GREEN** — poll `gh pr checks <#>` until the deploy-gate (Quality Checks), gitleaks, and the Cloudflare Workers build all pass. If any check is **red**, do **NOT** merge: report the failure, leave the PR open for a human, and skip to step 5.
7. **Queue the merge** on the green PR: `gh pr merge <#> --squash --auto --delete-branch`. The `hyperspeed-ci` reviewer approves it and auto-merge lands it; never pass `--admin`.
8. **That's the whole job — the box self-deploys.** If the merged change includes a baked Dockerfile pin (a `fluncle` bump, or a merged Claude Code sync PR), you do **nothing** further: at its first hourly tick at least two hours after its previous build, the on-box `fluncle-pin-watch` timer (rave-02) detects the new pin on `main`, rebuilds the image, pre-smokes it (versions, a publish-class command refused `forbidden`) BEFORE touching the live container, swaps, post-smokes, and **auto-rolls-back on any failure**, Discord-alerting on deploy or rollback. You never SSH, rebuild, or touch the box. (`docs/agents/hermes/pin-watch/`.)

### 4b. Report the BRAKE items

In the run output (and the PR body if one exists, under "Pulled the brake"): each braked item with the current pin, the latest, the drift class, the **reason** (major / manual-watch / auth-runtime-model / unparseable / inconsistent), and the `references/bump-procedure.md` pointer so the operator can ship it themselves. Add the one-line boat.dev "pinned, manual watch — re-verify the conductor with `render-conductor.sh --preflight` after the next base rebuild" note.

### 5. Stop

Output a tight report: the pins read, the drift found, what you **shipped** (PR link + merged — and for a baked pin, note that the box's `pin-watch` self-deploys it, usually within three hours), and what you **braked** (with reasons). Then exit. Do not loop back to step 1.

## Hard rails (these survive even if the rest is skipped)

- **One bounded sweep per run.** No catching up the whole tree; no second pass.
- **No human approves; Hyperspeed and CI do. When in doubt, stop.** Take only what the safety doctrine calls _clearly_ safe all the way; everything else is a report.
- **Never ship: a major bump, node/uv/gh, boat.dev, or anything touching auth/runtime/the model.** Report them; never merge them.
- **Never merge a red PR.** Wait for green; a failing check means report-and-leave, not merge.
- **You never touch the box.** The deploy, smoke, rollback, and single-flight for a baked-pin merge are all the on-box `fluncle-pin-watch` timer's job (`docs/agents/hermes/pin-watch/`). Your job ends at the merge — do not SSH, rebuild, or `op`.
- **Branch + PR, then merge-on-green** — never commit to `main` directly. The PR is the audit trail + the CI gate; the merge is gated on green.
- **Judge by the live drift, not by PR history.** A previously-closed maintenance PR is NOT a standing veto. If a pin is still stale on `main`, the bump is still due — even when an earlier PR for it was closed (a human often closes one to re-trigger you, not to reject the bump). Re-detect the drift and ship it: open a fresh PR (or reopen a matching closed one if its branch is intact). A genuine rejection shows up as the pin being deliberately HELD at its version (or excluded from the inventory), never as a bare closed PR — so do not read "closed" as "rejected" and refuse.
- **Stay in scope.** The inventory's runtime pins only — not the dependency catalog, not the model/voice. Out-of-scope drift is a mention, not an action.
- **Public-repo hygiene.** Never write a host name, IP, secret, `op://` path, or local filesystem path into any committed file or PR.
- **An empty sweep is a quiet no-op.** If nothing drifted, say "all pins current" in one line and exit — no PR, no box step, no noise.
