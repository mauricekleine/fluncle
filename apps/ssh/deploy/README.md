# SSH terminal updates

The `fluncle-ssh-freshen.timer` systemd timer starts [the updater](fluncle-ssh-freshen.sh) on the host. It watches `main`, builds the terminal and a temporary [SSH checker](ssh-smoke/main.go) from the same Go module, and installs only the terminal binary. The [watchdog](../watchdog) monitors the service independently.

## What the checker proves

The checker connects to loopback with an eight-second deadline, offers only `mlkem768x25519-sha256`, verifies a pinned host public key and completes guest authentication without opening a session. This works independently of the installed OpenSSH tools. It does not exercise the menu or the public API.

The checker leaves the server's key exchange policy unchanged. Both a server that accepts other algorithms and one that requires this hybrid algorithm can pass. Before restricting the server, publish the client requirements in the [terminal guide](../../web/content/docs/ssh.mdx), verify supported clients and arrange monitoring for refused connections. After the policy change, also confirm that a classical-only client fails at key exchange and that a supported client can open the menu and run `latest` with the original host identity.

## What a run does

1. Acquire a nonblocking lock. If another run holds it, exit without deploying.
2. Sync the public repository into `/opt/fluncle-ssh-build` with Git prompts and credential helpers disabled. If anonymous Git fails, resolve the full commit SHA through the public ref API and check the exact commit archive's root before using it.
3. Compare the deployed SHA with Git history or compare the saved source manifest in archive mode. A first run, unavailable baseline or changed Go input under `apps/ssh` (`*.go`, `go.mod`, `go.sum`, including the checker) triggers a build. Changes to the shell script, units or docs alone do not install them or restart the app.
4. Build both commands with `CGO_ENABLED=0` in a temporary directory. Boot the candidate on a free loopback port with temporary data and no GeoIP. Verify a handshake against its newly generated public key, then stop the candidate.
5. Check that the live host key file exists and is nonempty. Copy its public key into the temporary directory and verify the running service against this pin. Stop before swapping if these checks fail, the installed executable is unavailable or a previous run left a rollback copy.
6. Save the current binary as `fluncle-ssh.prev`, replace the binary atomically and restart the service. This disconnects existing sessions. Require an active service, an unchanged public key file and a fresh handshake against the saved pin. Only then record the new SHA and source manifest and remove the previous binary.
7. On a failed restart or check, restore the previous binary and repeat the restart and checks against the same pin. The updater also attempts recovery on HUP, INT or TERM during the swap and checks. A power loss or SIGKILL can prevent recovery.

The timer uses `--if-changed`. A `--dry-run` checks changed sources only and stops before the live checks and swap. Only `--force` requests an unconditional build. A lock conflict or a no-op supplies no handshake evidence.

## Install or update the timer

Install a Go toolchain suitable for [the module](../go.mod) on the unit's `PATH`. The [bootstrap script](../../../packages/skills/fluncle-hetzner-ops/scripts/deploy-ssh-app-service.sh) installs the initial binary, service unit and environment file. It bypasses the update checks and rollback.

For an existing installation, roll out the checker and any server policy change separately.

1. Before merging the checker, stop the timer and wait for an active run to finish. The installed script treats new Go files as a reason to restart. Verify independent console access, compare the host public key with a trusted record and save the current binary separately. A successful swap removes `.prev`.
2. Merge only the checker and install the matching script manually. The timer never updates its own script. With the original server policy still on `main`, run the attended pilot below. If the running server cannot complete a pinned hybrid handshake, stop for attended recovery.
3. Confirm the expected deployed SHA, host identity and an interactive login before resuming the timer. Hold the timer again before a separate policy release and repeat the attended checks.

Install the updater and run the pilot from the repository root. Check the log for a successful post-swap handshake at the intended commit.

```bash
sudo install -D -m 0755 apps/ssh/deploy/fluncle-ssh-freshen.sh \
  /opt/fluncle-ssh-freshen/fluncle-ssh-freshen.sh
sudo /opt/fluncle-ssh-freshen/fluncle-ssh-freshen.sh --force
```

Once the pilot and client checks pass, install or refresh the units and start the timer.

```bash
sudo install -m 0644 apps/ssh/deploy/fluncle-ssh-freshen.service /etc/systemd/system/
sudo install -m 0644 apps/ssh/deploy/fluncle-ssh-freshen.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now fluncle-ssh-freshen.timer
sudo systemctl start fluncle-ssh-freshen.service
journalctl -u fluncle-ssh-freshen.service -n 40 --no-pager
systemctl list-timers fluncle-ssh-freshen.timer
```

## Recovery

If rollback fails or a run ends abruptly, stop the timer. Inspect the running binary, on-disk executable, `.prev`, deployment records and host identity. Recover with the separately saved binary if necessary. Preserve the existing keys. If only the public key file is missing, restore the verified public key before retrying. Never accept a replacement key to make a check pass. Resolve any leftover `.prev` before restarting the timer. The updater refuses to overwrite it.

For a planned rollback after a policy change, stop the timer and revert the server policy first. Keep the helper source available while the new script is installed. Verify that the previous server accepts the original client's handshake before restoring the old script. Only then can you remove the helper source.

## Service settings and reporting

The updater leaves the service unit and `/etc/fluncle-ssh.env` intact. It reads `FLUNCLE_SSH_PORT` (the terminal defaults to `2222` if unset) and the absolute `FLUNCLE_SSH_DATA_DIR` without sourcing the file. Use single unquoted assignments as generated by the bootstrap script. The data directory must contain regular `ssh_host_ed25519_key` and `ssh_host_ed25519_key.pub` files. The updater checks private key file metadata only. The terminal reads the private key at startup.

The update runs independently of the primary database and requires no credentials. For optional Discord alerts and [status](https://www.fluncle.com/status) reporting, supply `DISCORD_ALERT_WEBHOOK` and `FLUNCLE_API_TOKEN` in the operator-managed `/etc/fluncle/ssh-freshen.env` (mode `0600`). Keep it outside the repository. The systemd unit loads it when present. A direct shell invocation does not load it. Curl receives sensitive settings on stdin.

The best-effort `self-deploy-ssh` health report uses `ok` for current or freshly deployed builds, `degraded` for failed builds, failed pre-swap checks or successful rollbacks, and `down` when rollback cannot confirm service health.

For a mirror or test fixture, set `SSHFRESHEN_PUBLIC_REF_URL` to a GitHub-shaped JSON ref with commit type and full SHA, and `SSHFRESHEN_PUBLIC_ARCHIVE_BASE` to the base serving a GitHub-shaped tarball at `/<sha>`. `SSHFRESHEN_GIT_TIMEOUT_SECS` bounds the preferred Git attempt (60 seconds by default). `SSHFRESHEN_SOURCE_MANIFEST_FILE` overrides the successful deployment manifest path.
