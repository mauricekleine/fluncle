---
name: fluncle-box-restore
description: >-
  Rebuild Fluncle's rave-02 agent box after it is lost, or drill that it could be rebuilt. Use when the box is dead, wiped, unreachable or being replaced, when restoring the box-state backup, or when asked whether a restore would work (its read-only preflight answers that). Holds the ordered runbook and its ordering constraints. Changing a live box (pins, secrets, crons) is fluncle-hermes-operator.
---

# Fluncle box restore — putting rave-02 back

rave-02 is the box every Fluncle automation runs on, a VM guest on the operator's private platform host: the Hermes container (a long-lived runtime with no chat platform and no model) plus dozens of host systemd timers (`ls -d docs/agents/hermes/*-timer`) driving the `--no-agent` sweeps. This skill is the one entry point for **resurrecting it**, and for answering the cheaper question — _could we?_ — before you ever need to.

The rebuild is assembled from the linked assets across the public repository and private companion; follow them in the order below. **Do not reconstruct any of it from source.** Each step below names the asset that does the work; follow the link, run the thing, come back.

**Neighbours, so the right skill wins:** [`fluncle-hermes-operator`](../fluncle-hermes-operator) changes a box that is still alive (pins, secrets, crons). The private platform repo creates the guest itself. This skill is the box being **gone**: it starts from that platform's guest script and carries the rebuild through to a verified box.

## Required companion

Before creating the guest, open `docs/rave-02/README.md` in the private `fluncle-labs` repo. It supplies the platform guest script, admin SSH route, secret templates, bootstrap command and fresh launch command. Ask the operator for access before starting if you cannot open it.

## Before the fire: could we restore right now?

Run this on any quiet day. It lists and reads remote backup metadata and renders the templates to a discarded stream.

```bash
bun packages/skills/fluncle-box-restore/scripts/preflight.ts
bun packages/skills/fluncle-box-restore/scripts/preflight.ts --json          # machine-readable
bun packages/skills/fluncle-box-restore/scripts/preflight.ts --drill         # + the full restore drill
```

The preflight checks the rebuild assets, timer plan, encryption key, recent box-state manifest and object size, recent database dump, both secret templates and every vault reference. Secrets require `op://` references. Only the sweep template accepts literal telemetry configuration. It validates the enable flag, exporters, protocol, interval, host and profile attributes, and a bare HTTP collector origin on shared IPv4 address space. Keep the actual values in the private companion.

**Its `unknown` is not a pass.** A check it cannot run — no bucket credentials, no `op`, no labs checkout — reports "could not verify" and the run exits **2**, distinct from a clean **0** and a failing **1**. Each non-passing check prints what to do about it. Env it reads (never prints): `FLUNCLE_BOXSTATE_KEY`, `R2_ACCOUNT_ID`, `FLUNCLE_BACKUP_R2_ACCESS_KEY_ID`, `FLUNCLE_BACKUP_R2_SECRET_ACCESS_KEY`, plus `FLUNCLE_LABS_DIR` or `--labs <dir>` for the companion checkout.

Child diagnostics may contain concrete vault paths or URLs. The preflight redacts those before reporting errors; preserve that boundary when adding checks or surfacing stderr.

`--drill` runs [`box-state-restore-drill.ts`](../../../docs/agents/hermes/scripts/box-state-restore-drill.ts) for real: fetch, verify against the manifest, decrypt, prove the tamper-detection bites, unpack, confirm the load-bearing set came back. The drill reads from remote storage and extracts into a private local scratch directory that it removes.

## Is the box actually gone?

Do not rebuild a box that is merely unreachable — a re-provision throws away accumulated state a reboot would have kept.

- **Every `/status` cron row stale but the web app fine** → the box, not Fluncle. Likely the whole guest or its host.
- **You cannot SSH in over the tailnet** → check the node in the Tailscale admin console, then ask the operator whether the hypervisor lists the guest as running. The node is tagged, so its key does not expire.
- **The hypervisor lists the guest as running** → it is a reachability problem. Fix that.
- **The guest or its disk is gone** → this runbook. If the hypervisor host itself is gone, the platform's own restore comes first; this runbook starts once it can create guests again.

## The rebuild, in order

**1. Create the guest.** Run the platform guest script named in the companion on the hypervisor. It provisions the admin and read-only observer logins, bootstrap OpenSSH, UFW, Tailscale, `op` and the Docker toolchain. Confirm the guest script completed before joining the tailnet.

**2. Join the tailnet and confirm admin access.** Follow the platform's guest README linked from the companion for tags, host metrics and access. From the operator's device, open a second terminal and confirm the normal admin login over Tailscale SSH. Remove the hypervisor's provisioning key from admin as the platform README directs.

**3. Install the bootstrap env.** Use the bootstrap command under **Install the bootstrap env** in the companion over the admin route from step 2. `OP_SERVICE_ACCOUNT_TOKEN` authenticates both env template renders and the Search Console credential read. Set `FLUNCLE_GSC_OP_REF` to the Search Console service-account JSON reference when running the Search Console integration. The sync skips that JSON when the reference is unset. Confirm `op --version` and that the bootstrap file is root-owned with mode `0600`.

**4. Install both secret templates.** Use the companion's template command to place them in the host's template directory. Keep both files root-owned with mode `0600`.

**5. Restore box state before starting Hermes.** Use [Restoring from leg 2](../../../docs/agents/hermes/backup-timer/README.md#restoring-from-leg-2-for-real) to verify and extract the archive to the host data directory. On a fresh guest, leave the container uncreated during extraction. Stop an existing container before extracting. Confirm the restored tree has the cron markers. Older archives can contain render state. Leave automatic rendering off and use the companion for any missing healthcheck configuration. The [backup documentation](../../../docs/agents/hermes/backup-timer/README.md#leg-2--the-box-state-snapshot) owns snapshot coverage and missing-key behavior.

**6. Install the host units and render current secrets.** From a Fluncle checkout on the guest, run `sudo bash docs/agents/hermes/install-host-timers.sh`. The [installer](../../../docs/agents/hermes/install-host-timers.sh) runs secrets sync first and enables the timers. The [sync](../../../docs/agents/hermes/secrets/fluncle-secrets-sync.sh) writes both env files on the host without a running container, replacing any archived sweep credentials with current values. Check the first sync's journal and confirm both rendered env files exist with mode `0600`. If Search Console is configured, also confirm the sync produced `.fluncle-gsc.json`.

**7. Build and launch Hermes.** From the prepared Fluncle repo root, run `bash docs/agents/hermes/pin-watch/rebuild-hermes.sh --build-restore` to build `fluncle-hermes:restore` with its input fingerprint. Follow **Fresh Hermes container** in the companion’s `docs/ops-runbook.md` to launch that image. The host mount must be owned by uid/gid 10000. [Pin-watch](../../../docs/agents/hermes/pin-watch/README.md) resumes self-deploy after the first launch, when it can read the running container's configuration.

**8. Verify the rebuild.** Run the checks below.

## Verification — how you know it worked

Not "it should be fine". Concretely, in this order:

1. **Timers.** `systemctl list-timers 'fluncle-*' 'pin-watch*'` — the live count matches what `install-host-timers.sh --dry-run` planned from the repo. A missing timer is a missing sweep, not a rounding error.
2. **Secrets rendered.** Both env files exist at `0600`, and the sweep env's key count matches the template's. `preflight.ts` reports that count; a short render means `op inject` partially failed.
3. **One sweep, by hand, before trusting the schedule.** `sudo systemctl start fluncle-<job>.service`, then `journalctl -u fluncle-<job>.service` — expect the sweep's JSON summary line with `ok: true`, and a fresh marker under the cron-output dir.
4. **`/status` green for the right reason.** Cross-check each green row against a fresh marker or backup object.
5. **The role boundary intact.** An agent-token read returns `{ok:true}` and a publish-class command comes back **403**. That is [`hermes-agent.md` § Verify](../../../docs/agents/hermes-agent.md); the pre-smoke in `pin-watch` runs the same pair, so a rebuilt box that passes it is a box whose credential is correctly scoped.
6. **The backup loop closed.** Run `preflight.ts` again against the rebuilt box. All seven checks passing is the definition of done, because it means the next rebuild is possible too.

Two timers ship operator-gated on a genuinely new box (the embed sweep wants a peak-RAM validation, the capture sweep wants its bucket) — `install-host-timers.sh` assumes a previously-validated box and enables every timer. On a first-ever provision, read those two timer READMEs before trusting them.
