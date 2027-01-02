# fluncle-pin-watch — the box self-deploy

The rave-02 (Hermes box) half of the version-currency loop. The [`fluncle-maintenance`](../../../../packages/skills/fluncle-maintenance) routine sweeps the pinned supply chain, opens a clearly-safe bump as a PR, and merges it on green — and then **stops**. This is what closes the loop: a small host systemd timer on rave-02 that watches `main` and, when a baked CLI pin **or the baked content** moves ahead of what the running container has, rebuilds the Hermes image and swaps the container — with a pre-smoke gate and an auto-rollback rail.

## The dual trigger: pins AND baked content

Pin-watch compares the running container's `fluncle version` and `claude --version` with the two Dockerfile pins. It also checks the baked fingerprint at `/opt/.hermes-baked-fp`. A script or skill can change without either CLI changing. A missing, unknown or different stamp counts as drift even when both pins match.

### Why the watch set is derived, not listed

The Dockerfile and its local `COPY` sources determine the watch set. The parser joins continuations, skips comments and `--from` stages, drops flags and takes the remaining operands before the destination. [The parser tests](../scripts/pin-watch-baked-paths.test.ts) check the actual Dockerfile. If a source fails validation, the watcher warns, alerts on scheduled runs and uses the existing roots in `BAKED_PATHS_FALLBACK`. Keep that list broad enough to cover every source when adding a new top-level root.

The script builds a temporary Git tree from the prepared files, including uncommitted changes, new files, symlinks, executable bits and any `.dockerignore` or `Dockerfile.dockerignore` rules. It hashes the sorted `git ls-tree -r` output with SHA-256. A clean checkout keeps its previous fingerprint. An exported archive with the same files produces that same stamp. The temporary index and objects stay separate from the checkout and are removed after hashing. Changes outside the watch set and file timestamps do not affect the result. The watch set conservatively includes files under a copied directory even when a later rule drops them.

Inspect a prepared context without Docker or network access. The default context for `--fingerprint` is the watcher's build directory.

```bash
PINWATCH_REPO_DIR="$PWD" bash docs/agents/hermes/pin-watch/rebuild-hermes.sh --fingerprint
```

## Fresh restore

Run this from the root of a clean source archive or checkout **after** applying the deployment's exclusions. Use the same preparation on the watcher checkout after each reset. Keep the inputs unchanged during the build.

```bash
bash docs/agents/hermes/pin-watch/rebuild-hermes.sh --build-restore
```

The command prints the fingerprint and passes it to Docker as `FLUNCLE_BAKED_FP` for `fluncle-hermes:restore`. It only builds the image. It leaves the watcher checkout, lock, cooldown, container and timers alone. Stop if the build fails. Follow the [launch and verification steps](../../hermes-agent.md#run) and install this same script on the host. A raw Docker build stamps `unknown`, which schedules a rebuild.

On a **disposable restore**, use an isolated host, disposable data and no production credentials. Keep the timer disabled. Set `test_repo` to a test repository with the same revision on `main`. Compare the printed fingerprint to the launched image, then run one normal tick in a new scratch directory.

```bash
(
  set -eu
  docker exec hermes cat /opt/.hermes-baked-fp
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  PINWATCH_REPO_URL="${test_repo:?set the disposable test repository}" PINWATCH_REPO_DIR="$scratch/checkout" \
    bash docs/agents/hermes/pin-watch/rebuild-hermes.sh --if-stale
)
```

Expect matching versions and hashes, `pins + baked content current`, zero quiesce duration and no image swap. A mismatch warrants checking the revision and deployment exclusions before enabling the timer. Keep the normal drift checks and restore verification in place. Both `--force` and `--dry-run` deliberately build and stop sweep timers.

## Why it runs on the host, outside the container

The host owns the Docker daemon. Its timer pulls the public repository and replaces the container when the prepared inputs change. Sweeps such as enrich and observe run inside the container.

## Serializing the rebuild against the sweeps

The rebuild is docker-heavy: a `docker build` plus a fistful of throwaway `--rm` pre-smoke `docker run`s, then the container swap. rave-02 also runs the recurring **sweep timers** (`fluncle-embed`, `fluncle-enrich`, `fluncle-label-lineage`, … — each a `*-timer` that fires its own `docker exec`). When a sweep fires _during_ a rebuild, the daemon contention (buildkit's "only one connection allowed", the rapid pre-smoke container create/delete churn) **SIGKILLs the sweep container (exit 137)** — confirmed on rave-02, and confirmed **not** an OOM (no kernel OOM log, RAM free, the sweep died seconds after starting). It self-heals on the next tick, but every rebuild that overlaps a sweep (~daily) throws a false failure alarm and burns a wasted tick.

So the rebuild **quiesces the sweeps** for its docker-heavy section. Immediately before the first `docker build` (i.e. _after_ the drift decision — a no-op `--if-stale` run never touches a timer; `--dry-run` does, because it still builds + pre-smokes):

- **Stop the active sweep timers.** They are enumerated **dynamically** — `systemctl list-units --type=timer --state=active … 'fluncle-*.timer'` — so a newly-added sweep is covered automatically, with **two exclusions**: `fluncle-healthcheck.timer` (the dead-man's-switch beacon must keep pinging `/status` through the rebake) and pin-watch's own timer (never stop the timer that scheduled this run — it is `pin-watch.timer`, already outside the `fluncle-*` glob, and is excluded defensively in case it is ever renamed).
- **Drain any sweep already mid-run.** After stopping the timers, it polls the `ActiveState` of each stopped timer's `.service` twin and waits while any is running, so the rebuild does not kill a sweep mid-run. The sweeps are `Type=oneshot`, so a running one reads `activating`, which `systemctl is-active` reports as not active. All sweeps share one deadline, `PINWATCH_SWEEP_DRAIN_TIMEOUT` (default 1500s, above the longest normal sweep). On timeout it logs and proceeds (a rare stuck sweep must not block the rebuild forever). Keep the drain, build and release together under the 45 minutes after which the sweeps treat `rebake.lock` as stale.
- **Guarantee the restart.** An `EXIT` trap (composed with the existing tmpfs-env cleanup trap) restarts **exactly** the timers it stopped, best-effort (`|| true` per timer, so one failing start never strands the rest). Because it rides the `EXIT` trap, it fires on success, on `die()`, on a build/pre-smoke failure, **and on the auto-rollback path** — a failed or rolled-back rebuild never leaves the box with its sweeps disabled, which would be worse than the bug it fixes. `INT`/`TERM` are trapped into an ordinary exit as well, so a `TimeoutStartSec` kill or an operator's `^C` still runs that guarantee instead of stranding the roster.

The quiesce is a no-op when there are no active sweep timers, and the whole mechanism only engages once a rebuild is actually committed to.

### Releasing the roster over a window

Getting the timers back is only half the problem: getting them back **all at once** is its own incident. A timer whose slot went by during the ~6-minute build comes back with an elapse already in the past, and systemd fires it **at the moment the timer unit is started** — by two different routes, and both land on the same instant:

- **The monotonic sweeps** (most of the roster) ride `OnUnitActiveSec`, which systemd measures from their **service's** last activation. Nothing about the stop/start moves that reference point, so a period that elapsed during the build is simply overdue the moment the timer is armed again. `Persistent=` has nothing to do with it — `systemd.timer(5)` states that flag "only has an effect on timers configured with `OnCalendar=`".
- **The `OnCalendar=` units** (`audit`, `backup`, `cluster`, `reach`, the three `*:0/15` pollers, …) all carry `Persistent=true`, which is exactly the documented catch-up: the service "is triggered immediately if it would have been triggered at least once during the time when the timer was inactive."

Start forty-odd of them inside one loop and forty-odd sweeps arrive at the box's single database write lane together, where the admission coordinator ([docs/database-performance.md](../../../database-performance.md)) serializes them: measured holds of 71s (`projection-maintenance`), 60s (`cover-masters`) and 37s (`artist-sweep`), eight more units giving up after the 120s admission wait, and an attended render tick losing its lease twice.

**Per-timer `RandomizedDelaySec` cannot fix this**, and the reason is worth stating because the intuition runs the other way. The catch-up fire is "subject to the delay imposed by `RandomizedDelaySec=`" — but systemd rolls that delay from the restart instant, so a 90-second jitter still lands the whole fleet inside one 90-second window. Jitter dissolves _phase alignment_ over a long run, which is what it was added for; it cannot widen a burst that starts from a single instant. The spread has to come from the release itself.

So a run that reaches a **clean end** releases the roster over a window instead:

- **Spacing the starts IS the stagger.** Both routes above fire at `systemctl start` of the timer, so spacing the starts spaces the firings — and the overdue tick is still honoured rather than dropped. Nothing has to be cleared to get this: no stamp file is touched and `Persistent=` is left exactly as the unit files declare it, which matters because poking at that flag is how a monotonic timer ends up stranded at `NextElapse=infinity` ([../timer-watchdog/README.md](../timer-watchdog/README.md)). The `rearm_stalled_timer` kick rides inside the same loop, so its `systemctl start` of the _service_ is spaced too.
- **The order is deterministic and spreads the long holders.** The units measured holding the write lane longest — `artist-sweep`, `capture`, `cover-masters`, `crawl`, `projection-maintenance` — are distributed evenly across the sequence rather than left adjacent, with the short units filling the gaps between them. Both groups are sorted first, so the same roster releases in the same order every rebake and a bad release is reproducible. The order and the spacing are logged.
- **The window is a knob.** `PINWATCH_RELEASE_STAGGER_SECS` sets it in seconds; an invalid value refuses **before anything is built**, beside the resource-ceiling validation, so the refusal can never land after the swap with the roster stopped. Left unset it is sized from the roster (9s per timer, floored at 60s and capped at 900s — a ~46-timer box gets a ~7-minute window, ~9s apart). An explicit `0` collapses the release back to one instant.
- **Only a clean end waits.** The staggered release is called from exactly two places: the `--dry-run` exit and the post-deploy exit, the latter _after_ the post-swap smoke passed and the prune finished, so the rollback decision is already behind it. Every failure path — an aborted build, a failed pre-smoke, a rollback, any `die()` — falls through to the `EXIT` trap, which restores the roster **immediately**. Trading a convoy for a roster stopped for minutes after a failed rebuild would be the worse bug.

`pin-watch.service` carries a `TimeoutStartSec` sized to hold the slowest rebuild _plus_ the widest window, and a test pins it above the script's own window ceiling so the two cannot drift apart.

## Credential-free by design

It puts **no token on the box** and reads nothing from `op`:

- **Build context:** the Fluncle repo is public, so the clone at `/opt/fluncle-build` needs no key.
- **Secrets:** the new container reuses the **running container's own runtime env**, captured via `docker inspect` (the container's env minus the image's baked `ENV` = the `--env-file` vars). That capture lives only in a `tmpfs` file for the duration of the swap; nothing is written to host disk persistently, and no secret is ever read from `op`. (The values are already on the box — they were `op read` into the container's env at the last operator deploy.)

The one credential the box does NOT hold is the op service-account token, on purpose: the box never needs to _read_ a secret, only to _carry forward_ the ones it already runs with. (If a future need arises to rotate secrets on the box, that's the only thing that would want a read-only, scoped service token — see the maintenance skill's note.)

## What a run does (`rebuild-hermes.sh`)

The timer uses `--if-stale`. The operator can force a rebuild with `--force` or `PINWATCH_FORCE_IMMEDIATE=1`. A `--dry-run` builds and pre-smokes without swapping. The standalone `--fingerprint` and `--build-restore` modes exit before this sequence.

1. **Take the lock** with `flock` to serialize watcher runs.
2. **Sync** the public repo into `/opt/fluncle-build` by cloning or fetching and resetting to `origin/main`.
3. **Compare pins and prepared inputs.** Matching pins and fingerprint end a normal run here. On drift the watcher checks the time in `/opt/fluncle-pin-watch/last-build-at` (override with `PINWATCH_LAST_BUILD_FILE` for tests). Each watcher build attempt, including a failure or dry run, records its start before Docker builds. During the next 7,200 seconds a normal tick with drift reports `queue_depth: 1` and leaves sweeps running. The next eligible tick fetches the latest `main`. A malformed timestamp requires operator attention. [hermes-pin-drift](../../../../.github/scripts/hermes-pin-drift.sh) checks upstream releases. The operator's agent layer maintains the Claude Code pin and [managed settings](../claude-managed-settings.d/).
4. **Capture** the running container's runtime env into a `0600` tmpfs file (the rollback-reversibility step) + record the current image as the rollback target.
5. **Quiesce the sweep timers** (only once a rebuild is committed to — see [§ Serializing the rebuild against the sweeps](#serializing-the-rebuild-against-the-sweeps)): stop the active `fluncle-*.timer` sweeps, drain any sweep already mid-run, and arm an EXIT trap that **guarantees** they are restarted on every exit path.
6. **Build** the new image (`fluncle-hermes:v<date>-<sha>`), repo-root context, `-f docs/agents/hermes/Dockerfile`.
7. **Pre-smoke the NEW image in throwaway containers — before the live one is touched:** `fluncle version` == the pin; `claude --version` == the pin; `fluncle admin tracks publish <sentinel> --json` returns the exact `forbidden` code for the captured agent token (proving authentication and the role boundary in middleware, before its handler can open the primary database); and a **runtime container** starts under the production security flags on a scratch `tmpfs` `/opt/data` owned by uid 10000, stays running past a settle, and lets the `hermes` user write its `$HOME`. The pre-smoke makes no primary-database read, so database unavailability cannot block rebuild or swap. Any failure → abort, alert, **the live box is never touched**.
8. **Swap** (the only moment the live container changes): stop+rm, `docker run` the new image with the captured env + the canonical `§ Run` flags, including the **resource ceiling** — `PINWATCH_CPUS` / `PINWATCH_MEMORY_GIB` (defaults `3` / `6`, `--memory-swap` pinned equal to `--memory` because the host has no swap), read once into the globals the swap and the rollback both create from, and raised to the LIVE container's own limits when the operator has already set something higher with `docker update`. An invalid override refuses before anything is built.
9. **Post-swap smoke:** the container is `Running` and `fluncle` answers.
10. **On any post-swap failure → ROLLBACK:** restore the previous image, confirm it's up, alert loudly. If the rollback itself fails, fire the loudest alert and stop for a human. **The box is never left broken.**
11. **Release the sweep timers.** A run that reached a clean end (a landed deploy, or `--dry-run`) starts them again **over a window**, long write-lane holders spread apart — see [§ Releasing the roster over a window](#releasing-the-roster-over-a-window). Every other exit — an aborted build, a failed pre-smoke, a rollback, any `die()` — restores them **immediately** through the EXIT trap from step 5. Either way, the stopped timers are started again before the process exits.

Discord alerts (deploy / rollback / failure) use the `DISCORD_ALERT_WEBHOOK` already in the container's env — no config file.

Bearer headers and secret webhook/beacon URLs reach curl through escaped config on stdin (`--config -`), never argv.

Each watcher run also reports a **`self-deploy` health check** to the public [`/status`](https://www.fluncle.com/status) board (POST `/api/v1/admin/health`, agent tier) so the self-maintenance loop is visible alongside the other services: `ok` when current or freshly deployed, `degraded` when a bump failed to build / pre-smoke or was rolled back (box healthy on the prior tools, a human should look), `down` if a rollback itself failed. It reuses the **agent token already in the container's env** (the same one the pre-smoke role-boundary probe uses) — no token on disk, none from `op` — and the message is public-safe and deliberately vague (no host, no tool VERSIONS — those are internal — and no raw error; the version detail rides only the operator-only Discord alerts). If the timer ever stops, the row simply goes stale on `/status`, which is itself the signal that the box may be silently drifting.

Every attempt past the single-flight lock also appends **one run-ledger row** (`fluncle-pin-watch`, the same emitter every sweep carries), because the two signals above are moments and the ledger is the durable record. The line states facts and no verdict — `checked` is 1 once the tick has actually compared the box's versions against main's, `produced` is 1 when a swap landed, `errors` is 1 on any FATAL path, and `queue_depth` is 1 while drift is known and undeployed, including the deferred window. A failed build remains queued and its non-zero exit makes the derived verdict `ok: false`; its next attempt waits for the window unless the operator forces it. `quiesce_started_at`, `quiesce_ended_at`, and `quiesce_duration_seconds` report the actual timer-stop interval through the staggered or immediate restore, with null timestamps and zero duration on ticks that never quiesce. Read the rows with `fluncle admin telemetry read --unit fluncle-pin-watch`; a tick that only loses the lock reports nothing, because the run holding the lock is the attempt.

The host unit executes the self-deploy directly rather than entering primary-database admission. Rebuild, smoke, rollback, and timer restoration are control-plane work that must continue during a database outage; the small receipt-backed `/status` post is optional telemetry and never authorizes suppressing that payload.

## Deploy (on rave-02, one time)

```bash
# 1. Drop the script (0755) at its deployed path.
sudo install -D -m 0755 docs/agents/hermes/pin-watch/rebuild-hermes.sh \
  /opt/fluncle-pin-watch/rebuild-hermes.sh

# 2. Install the units.
sudo install -m 0644 docs/agents/hermes/pin-watch/pin-watch.service /etc/systemd/system/
sudo install -m 0644 docs/agents/hermes/pin-watch/pin-watch.timer   /etc/systemd/system/
sudo systemctl daemon-reload

# 3. Check one normal tick before enabling the timer.
sudo systemctl start pin-watch.service
journalctl -u pin-watch.service -n 40 --no-pager
sudo systemctl enable --now pin-watch.timer
systemctl list-timers pin-watch.timer
```

The script is a no-op when current. Repeated ticks during a rebuild window report known drift without stopping any sweeps.

The runtime smoke holds no credentials and never mounts the real `/opt/data`; that is what makes it safe for both normal and `--dry-run` rebuilds. It proves image boot, the idle main process (`tini` → `box-entrypoint`) staying up under the production security flags, and that the image's `hermes` user (uid/gid 10000, home `/opt/data`) can write a home owned the way the production mount is. It never touches the real mount, so it does not prove the host `~/.hermes` directory's ownership; the first sweep ticks after a swap are what exercise that.

The swap's `docker run` line ends in `gateway run`. The current image ignores its arguments (the entrypoint only idles); the arguments stay so a rollback to an older image, which needs them, starts through the same line.

## Testing the rollback rail

The rollback rail is the safety net (it restores the previous image if a future bump passes pre-smoke but then fails to come up). Drill it without putting the box at risk: `PINWATCH_TEST_FAIL_POSTSMOKE=1` forces the _first_ (post-swap) health check to fail exactly once — the box swaps to the freshly-built image, "fails", and is restored to the previous image (the second health check, the rollback's own, runs for real). Both images are known-good, so the container stays healthy throughout; it just exercises the recovery path end to end.

```bash
sudo env PINWATCH_TEST_FAIL_POSTSMOKE=1 /opt/fluncle-pin-watch/rebuild-hermes.sh --force
```

Expect: `swapping … -> <new>` → `TEST: forcing this post-swap smoke to fail` → `rolling back to <previous>` → `FATAL: rolled back …` (a rollback exits non-zero by design), a `↩️ ROLLED BACK` Discord alert, and `docker ps` back on the previous image, healthy.

Because the drill walks the real rollback path, it also posts a `degraded` `self-deploy` check, so the [`/status`](https://www.fluncle.com/status) row shows amber until the next hourly tick (or a manual `sudo /opt/fluncle-pin-watch/rebuild-hermes.sh`) posts `ok` again. That's expected — the box itself stays healthy throughout.
