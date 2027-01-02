#!/usr/bin/env bash

set -euo pipefail

curl_config() {
	local key="$1" value="$2"
	value="${value//\\/\\\\}"
	value="${value//\"/\\\"}"
	value="${value//$'\n'/\\n}"
	value="${value//$'\r'/\\r}"
	value="${value//$'\t'/\\t}"
	printf '%s = "%s"\n' "$key" "$value"
}

REPO_URL="${SSHFRESHEN_REPO_URL:-https://github.com/mauricekleine/fluncle.git}"
REPO_DIR="${SSHFRESHEN_REPO_DIR:-/opt/fluncle-ssh-build}"
STATE_DIR="${SSHFRESHEN_STATE_DIR:-/opt/fluncle-ssh-freshen}"
SHA_FILE="${SSHFRESHEN_SHA_FILE:-$STATE_DIR/deployed-sha}"
SOURCE_MANIFEST_FILE="${SSHFRESHEN_SOURCE_MANIFEST_FILE:-$STATE_DIR/deployed-source-manifest.sha256}"
LOCK="${SSHFRESHEN_LOCK:-/run/lock/fluncle-ssh-freshen.lock}"

PUBLIC_REF_URL="${SSHFRESHEN_PUBLIC_REF_URL:-https://api.github.com/repos/mauricekleine/fluncle/git/ref/heads/main}"
PUBLIC_ARCHIVE_BASE="${SSHFRESHEN_PUBLIC_ARCHIVE_BASE:-https://codeload.github.com/mauricekleine/fluncle/tar.gz}"
GIT_TIMEOUT_SECS="${SSHFRESHEN_GIT_TIMEOUT_SECS:-60}"

GO_CACHE_ROOT="${SSHFRESHEN_GO_CACHE:-$STATE_DIR/go}"

SERVICE="${SSHFRESHEN_SERVICE:-fluncle-ssh}"
APP_DIR="${SSHFRESHEN_APP_DIR:-/opt/fluncle-ssh}"
APP_BIN="${SSHFRESHEN_APP_BIN:-$APP_DIR/fluncle-ssh}"
PREV_BIN="$APP_BIN.prev"
SERVICE_ENV="${SSHFRESHEN_SERVICE_ENV:-/etc/fluncle-ssh.env}"

APP_SRC="apps/ssh"

WORKER_URL="${SSHFRESHEN_WORKER_URL:-https://www.fluncle.com}"

MODE="--if-changed"
case "${1:-}" in
--force) MODE="--force" ;;
--dry-run) MODE="--dry-run" ;;
esac

log() { printf '[ssh-freshen] %s\n' "$*" >&2; }
die() {
	log "FATAL: $*"
	exit 1
}

file_digest() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}
case "$GIT_TIMEOUT_SECS" in
'' | *[!0-9]* | 0) die "SSHFRESHEN_GIT_TIMEOUT_SECS must be a positive integer" ;;
esac

exec 9>"$LOCK"
flock -n 9 || {
	log "another run holds the lock; exiting"
	exit 0
}

command -v go >/dev/null || die "go toolchain not found — install it (the one provisioning pre-req; see apps/ssh/deploy/README.md)"

alert() {
	[ -n "${DISCORD_ALERT_WEBHOOK:-}" ] || return 0
	curl -fsS -m 10 -H 'Content-Type: application/json' \
		-d "$(printf '{"content":%s}' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/')")" \
		--config - <<<"$(curl_config url "${DISCORD_ALERT_WEBHOOK}")" >/dev/null 2>&1 || true
}

post_health() {
	[ -n "${FLUNCLE_API_TOKEN:-}" ] || return 0
	local status="$1" esc at producer core digest key body reconcile_body response http_status response_body attempt
	esc="$(printf '%s' "$2" | sed 's/\\/\\\\/g; s/"/\\"/g')"
	at="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
	producer="ssh-freshen"
	core="$(printf '{"at":"%s","checks":[{"latencyMs":null,"message":"%s","service":"self-deploy-ssh","status":"%s","transitioned":false}],"producer":"%s"}' \
		"$at" "$esc" "$status" "$producer")"
	if command -v sha256sum >/dev/null 2>&1; then
		digest="$(printf '%s' "$core" | sha256sum | awk '{print $1}')"
	else
		digest="$(printf '%s' "$core" | shasum -a 256 | awk '{print $1}')"
	fi
	key="health.snapshot:${producer}:${at}"
	body="$(printf '{"at":"%s","checks":[{"service":"self-deploy-ssh","status":"%s","message":"%s","latencyMs":null,"transitioned":false}],"operationKey":"%s","producer":"%s","requestDigest":"%s"}' \
		"$at" "$status" "$esc" "$key" "$producer" "$digest")"
	reconcile_body="$(printf '{"operationId":"health.snapshot","operationKey":"%s","requestDigest":"%s"}' "$key" "$digest")"

	for attempt in 1 2; do
		http_status=""
		if http_status="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
			-H 'Content-Type: application/json' --config - \
			-d "$body" "${WORKER_URL%/}/api/v1/admin/health" \
			<<<"$(curl_config header "Authorization: Bearer ${FLUNCLE_API_TOKEN}")" 2>/dev/null)"; then
			case "$http_status" in
			2??) return 0 ;;
			4??)
				log "record_health rejected the snapshot (best-effort, not replayed)"
				return 0
				;;
			esac
		fi

		if ! response="$(curl -sS -m 10 -w $'\n%{http_code}' \
			-H 'Content-Type: application/json' --config - \
			-d "$reconcile_body" "${WORKER_URL%/}/api/v1/admin/operation-receipts/resolve" \
			<<<"$(curl_config header "Authorization: Bearer ${FLUNCLE_API_TOKEN}")" 2>/dev/null)"; then
			log "record_health reconciliation unavailable; snapshot was not replayed"
			return 0
		fi
		http_status="${response##*$'\n'}"
		response_body="${response%$'\n'*}"
		case "$http_status" in
		2??) ;;
		*)
			log "record_health reconciliation unavailable; snapshot was not replayed"
			return 0
			;;
		esac
		if grep -Eq '"outcome"[[:space:]]*:[[:space:]]*"committed"' <<<"$response_body"; then
			return 0
		fi
		if grep -Eq '"outcome"[[:space:]]*:[[:space:]]*"safely-retryable"' <<<"$response_body" && [ "$attempt" -lt 2 ]; then
			continue
		fi
		log "record_health reconciliation did not authorize replay"
		return 0
	done
}

mkdir -p "$STATE_DIR"
SOURCE_DIR="$REPO_DIR"
SYNC_KIND="git"
public_git() {
	if command -v timeout >/dev/null 2>&1; then
		timeout --foreground "${GIT_TIMEOUT_SECS}s" env GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false \
			git -c credential.helper= "$@"
	else
		env GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false git -c credential.helper= "$@"
	fi
}
git_sync() {
	local clone_dir
	if [ -d "$REPO_DIR/.git" ]; then
		if ! public_git -C "$REPO_DIR" fetch origin main -q; then
			return 1
		fi
	else
		clone_dir="${REPO_DIR}.next.$$"
		rm -rf "$clone_dir"
		if ! public_git clone "$REPO_URL" "$clone_dir" -q; then
			rm -rf "$clone_dir"
			return 1
		fi
		rm -rf "$REPO_DIR"
		mv "$clone_dir" "$REPO_DIR"
	fi
	git -C "$REPO_DIR" checkout -q -B main origin/main || return 1
	git -C "$REPO_DIR" reset --hard -q origin/main || return 1
}

if command -v git >/dev/null 2>&1 && git_sync; then
	NEW_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
else
	log "anonymous git sync failed; falling back to the public commit archive"
	command -v curl >/dev/null 2>&1 || die "curl not found for public archive fallback"
	command -v tar >/dev/null 2>&1 || die "tar not found for public archive fallback"
	ARCHIVE_WORK="$(mktemp -d "${TMPDIR:-/tmp}/ssh-source.XXXXXX")"
	REF_JSON="$ARCHIVE_WORK/ref.json"
	ARCHIVE="$ARCHIVE_WORK/source.tar.gz"
	ARCHIVE_LIST="$ARCHIVE_WORK/source.list"
	if ! curl -fsSL --retry 2 --retry-all-errors --retry-delay 2 \
		--connect-timeout 10 --max-time 30 -H 'Accept: application/vnd.github+json' \
		-o "$REF_JSON" "$PUBLIC_REF_URL"; then
		rm -rf "$ARCHIVE_WORK"
		die "could not resolve the public main commit"
	fi
	REF_PARSER="$ARCHIVE_WORK/parse-ref.go"
	cat >"$REF_PARSER" <<'GO'
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
)

func main() {
	if len(os.Args) != 2 {
		os.Exit(1)
	}
	input, err := os.Open(os.Args[1])
	if err != nil {
		os.Exit(1)
	}
	defer input.Close()
	var ref struct {
		Object struct {
			SHA  string `json:"sha"`
			Type string `json:"type"`
		} `json:"object"`
	}
	decoder := json.NewDecoder(input)
	if err := decoder.Decode(&ref); err != nil {
		os.Exit(1)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		os.Exit(1)
	}
	if ref.Object.Type != "commit" {
		os.Exit(1)
	}
	fmt.Print(ref.Object.SHA)
}
GO

	mkdir -p "$GO_CACHE_ROOT/path" "$GO_CACHE_ROOT/build" "$GO_CACHE_ROOT/bin"
	REF_PARSER_BIN="$GO_CACHE_ROOT/bin/parse-ref-$(file_digest "$REF_PARSER")"
	if [ ! -x "$REF_PARSER_BIN" ]; then
		if ! (cd "$ARCHIVE_WORK" &&
			CGO_ENABLED=0 GOPATH="$GO_CACHE_ROOT/path" GOCACHE="$GO_CACHE_ROOT/build" \
				go build -o "$REF_PARSER_BIN.$$" "$REF_PARSER") ||
			! mv -f "$REF_PARSER_BIN.$$" "$REF_PARSER_BIN"; then
			rm -f "$REF_PARSER_BIN.$$"
			rm -rf "$ARCHIVE_WORK"
			die "could not build the public ref parser"
		fi
	fi
	NEW_SHA="$("$REF_PARSER_BIN" "$REF_JSON" 2>/dev/null || true)"
	if ! [[ "$NEW_SHA" =~ ^[0-9a-f]{40}$ ]]; then
		rm -rf "$ARCHIVE_WORK"
		die "the public main ref did not resolve to a commit SHA"
	fi
	if ! curl -fsSL --retry 2 --retry-all-errors --retry-delay 2 \
		--connect-timeout 10 --max-time 90 -o "$ARCHIVE" \
		"$PUBLIC_ARCHIVE_BASE/$NEW_SHA"; then
		rm -rf "$ARCHIVE_WORK"
		die "could not fetch the public source archive for ${NEW_SHA:0:12}"
	fi
	if ! tar -tzf "$ARCHIVE" >"$ARCHIVE_LIST"; then
		rm -rf "$ARCHIVE_WORK"
		die "public source archive is not a readable tarball"
	fi
	ARCHIVE_ROOT="$(sed -n '1p' "$ARCHIVE_LIST")"
	case "$ARCHIVE_ROOT" in
	*-"$NEW_SHA"/) ;;
	*)
		rm -rf "$ARCHIVE_WORK"
		die "public source archive identity did not match ${NEW_SHA:0:12}"
		;;
	esac
	if grep -Eq '(^/|(^|/)\.\.(/|$))' "$ARCHIVE_LIST"; then
		rm -rf "$ARCHIVE_WORK"
		die "public source archive contains an unsafe path"
	fi
	ARCHIVE_SOURCE="$STATE_DIR/source.next.$$"
	rm -rf "$ARCHIVE_SOURCE"
	mkdir -p "$ARCHIVE_SOURCE"
	if ! tar -xzf "$ARCHIVE" --strip-components=1 -C "$ARCHIVE_SOURCE"; then
		rm -rf "$ARCHIVE_SOURCE" "$ARCHIVE_WORK"
		die "could not unpack the public source archive"
	fi
	rm -rf "$ARCHIVE_WORK"
	[ -f "$ARCHIVE_SOURCE/$APP_SRC/go.mod" ] || {
		rm -rf "$ARCHIVE_SOURCE"
		die "public source archive is missing the SSH build context"
	}
	rm -rf "$STATE_DIR/source"
	mv "$ARCHIVE_SOURCE" "$STATE_DIR/source"
	SOURCE_DIR="$STATE_DIR/source"
	SYNC_KIND="archive"
fi

[[ "$NEW_SHA" =~ ^[0-9a-f]{40}$ ]] || die "synced source has no full commit SHA"
OLD_SHA="$(cat "$SHA_FILE" 2>/dev/null || true)"

compiled_manifest() {
	local root="$1" file digest
	(
		cd "$root"
		while IFS= read -r -d '' file; do
			if command -v sha256sum >/dev/null 2>&1; then
				digest="$(sha256sum "$file" | awk '{print $1}')"
			else
				digest="$(shasum -a 256 "$file" | awk '{print $1}')"
			fi
			printf '%s  %s\n' "$digest" "$file"
		done < <(find "$APP_SRC" -type f \( -name '*.go' -o -name go.mod -o -name go.sum \) -print0 | sort -z)
	)
}
command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
	die "sha256sum/shasum not found for source identity"
NEW_MANIFEST="$(compiled_manifest "$SOURCE_DIR")"
[ -n "$NEW_MANIFEST" ] || die "synced source contains no compiled SSH inputs"

should_build=0
reason=""
if [ "$MODE" = "--force" ]; then
	should_build=1
	reason="forced"
elif [ -z "$OLD_SHA" ]; then
	should_build=1
	reason="no baseline (first run)"
elif [ "$SYNC_KIND" = "git" ] && ! git -C "$REPO_DIR" cat-file -e "${OLD_SHA}^{commit}" 2>/dev/null; then
	should_build=1
	reason="recorded baseline $OLD_SHA unreachable — re-baselining"
elif [ "$OLD_SHA" = "$NEW_SHA" ]; then
	should_build=0
	reason="already at $NEW_SHA"
elif [ "$SYNC_KIND" = "git" ]; then
	changed="$(git -C "$REPO_DIR" diff --name-only "$OLD_SHA" "$NEW_SHA" -- "$APP_SRC" |
		grep -E '\.go$|/go\.(mod|sum)$' || true)"
	if [ -n "$changed" ]; then
		should_build=1
		reason="apps/ssh sources changed: $(printf '%s' "$changed" | tr '\n' ' ')"
	else
		should_build=0
		reason="no compiled-source change in $OLD_SHA..$NEW_SHA"
	fi
elif [ ! -f "$SOURCE_MANIFEST_FILE" ]; then
	should_build=1
	reason="no deployed source manifest — safely re-baselining from the public archive"
elif [ "$(cat "$SOURCE_MANIFEST_FILE")" = "$NEW_MANIFEST" ]; then
	should_build=0
	reason="no compiled-source change in $OLD_SHA..$NEW_SHA"
else
	should_build=1
	reason="apps/ssh compiled sources changed in $OLD_SHA..$NEW_SHA"
fi

log "$OLD_SHA -> $NEW_SHA | $reason"
if [ "$should_build" != "1" ]; then
	log "no rebuild needed — no-op"
	post_health ok "SSH terminal current"
	exit 0
fi

BUILD_OUT="$(mktemp -d "${TMPDIR:-/tmp}/ssh-freshen.XXXXXX")"
trap 'rm -rf "$BUILD_OUT"' EXIT
NEW_BIN="$BUILD_OUT/fluncle-ssh"
SSH_SMOKE="$BUILD_OUT/ssh-smoke"

mkdir -p "$GO_CACHE_ROOT/path" "$GO_CACHE_ROOT/build"
log "building $NEW_BIN from $SOURCE_DIR/$APP_SRC (commit ${NEW_SHA:0:12})"
if ! (
	export CGO_ENABLED=0 GOPATH="$GO_CACHE_ROOT/path" GOCACHE="$GO_CACHE_ROOT/build"
	cd "$SOURCE_DIR/$APP_SRC" &&
		go build -o "$NEW_BIN" . &&
		go build -o "$SSH_SMOKE" ./deploy/ssh-smoke
); then
	alert "🛰️ ssh-freshen: BUILD FAILED for ${NEW_SHA:0:12}. Keeping the current SSH binary."
	post_health degraded "an SSH terminal update failed to build; staying on the current binary"
	die "go build failed"
fi
[ -x "$NEW_BIN" ] || die "build produced no executable at $NEW_BIN"
[ -x "$SSH_SMOKE" ] || die "build produced no SSH smoke check"

presmoke_fail() {
	alert "🛰️ ssh-freshen: PRE-SMOKE FAILED ($1) for ${NEW_SHA:0:12}. Keeping the current SSH binary."
	post_health degraded "an SSH terminal update failed validation; box untouched on the current binary"
	die "pre-smoke failed: $1"
}

port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
SMOKE_PORT=""
for p in 42422 42423 42424 42425 42426; do
	if port_free "$p"; then
		SMOKE_PORT="$p"
		break
	fi
done
[ -n "$SMOKE_PORT" ] || presmoke_fail "no free loopback port for the isolated boot"

SMOKE_DATA="$BUILD_OUT/data"
mkdir -p "$SMOKE_DATA"
SMOKE_LOG="$BUILD_OUT/boot.log"
FLUNCLE_SSH_HOST=127.0.0.1 FLUNCLE_SSH_PORT="$SMOKE_PORT" \
	FLUNCLE_SSH_DATA_DIR="$SMOKE_DATA" FLUNCLE_GEOIP_DB="" \
	"$NEW_BIN" >"$SMOKE_LOG" 2>&1 &
SMOKE_PID=$!

cleanup_smoke() {
	kill "$SMOKE_PID" >/dev/null 2>&1 || true
	wait "$SMOKE_PID" 2>/dev/null || true
}
trap 'cleanup_smoke; rm -rf "$BUILD_OUT"' EXIT

booted=0
for _ in $(seq 1 50); do
	if ! kill -0 "$SMOKE_PID" 2>/dev/null; then
		presmoke_fail "new binary exited during boot ($(tr -d '\n' <"$SMOKE_LOG" | tail -c 200))"
	fi
	if ! port_free "$SMOKE_PORT"; then
		booted=1
		break
	fi
	sleep 0.2
done
[ "$booted" = "1" ] || presmoke_fail "new binary did not open $SMOKE_PORT within ~10s"

if ! "$SSH_SMOKE" "$SMOKE_PORT" "$SMOKE_DATA/ssh_host_ed25519_key.pub"; then
	presmoke_fail "new binary failed the pinned hybrid SSH handshake"
fi
cleanup_smoke
trap 'rm -rf "$BUILD_OUT"' EXIT
log "pre-smoke passed"

if [ "$MODE" = "--dry-run" ]; then
	log "dry-run: ${NEW_SHA:0:12} built and pre-smoke passed; leaving the live service untouched"
	exit 0
fi

command -v systemctl >/dev/null || die "systemctl not found — cannot manage $SERVICE"
mkdir -p "$STATE_DIR"

LIVE_PORT="$(sed -n 's/^FLUNCLE_SSH_PORT=//p' "$SERVICE_ENV")" || presmoke_fail "cannot read service environment"
LIVE_PORT="${LIVE_PORT:-2222}"
LIVE_DATA="$(sed -n 's/^FLUNCLE_SSH_DATA_DIR=//p' "$SERVICE_ENV")" || presmoke_fail "cannot read service environment"
[[ "$LIVE_DATA" = /* && -d "$LIVE_DATA" ]] || presmoke_fail "missing live SSH data directory"
HOST_KEY="$LIVE_DATA/ssh_host_ed25519_key"
[[ -f "$HOST_KEY" && -s "$HOST_KEY" && ! -L "$HOST_KEY" ]] || presmoke_fail "missing live host key for restart"
LIVE_KEY="$HOST_KEY.pub"
LIVE_PIN="$BUILD_OUT/live.pub"
[[ -f "$LIVE_KEY" && ! -L "$LIVE_KEY" ]] || presmoke_fail "missing live host public key"
cp -P "$LIVE_KEY" "$LIVE_PIN" || presmoke_fail "cannot snapshot live host public key"
"$SSH_SMOKE" "$LIVE_PORT" "$LIVE_PIN" || presmoke_fail "current service failed the pinned hybrid SSH handshake"

[[ -f "$APP_BIN" && -x "$APP_BIN" && ! -L "$APP_BIN" ]] || presmoke_fail "missing executable rollback binary"
[[ ! -e "$PREV_BIN" && ! -L "$PREV_BIN" ]] || presmoke_fail "unresolved rollback copy, inspect before retrying"
install -m 0755 "$APP_BIN" "$PREV_BIN" || presmoke_fail "cannot snapshot the current binary"
install -m 0755 "$NEW_BIN" "$APP_BIN.new"

service_healthy() {
	systemctl restart "$SERVICE" || return 1
	sleep 3
	systemctl is-active --quiet "$SERVICE" || return 1

	[[ -f "$LIVE_KEY" && ! -L "$LIVE_KEY" ]] && cmp -s "$LIVE_PIN" "$LIVE_KEY" || return 1
	"$SSH_SMOKE" "$LIVE_PORT" "$LIVE_PIN"
}

rollback() {
	trap '' HUP INT TERM
	log "swap interrupted or unhealthy, rolling back"
	if install -m 0755 "$PREV_BIN" "$APP_BIN.rb" &&
		mv -f "$APP_BIN.rb" "$APP_BIN" &&
		service_healthy; then
		rm -f "$PREV_BIN"
		alert "↩️ ssh-freshen: ${NEW_SHA:0:12} ROLLED BACK to the previous SSH binary (running). A human should look."
		post_health degraded "rolled back a failed SSH terminal update; healthy on the previous binary"
		die "rolled back after a failed deploy"
	fi
	alert "🔴 ssh-freshen: ROLLBACK FAILED, SSH terminal health unconfirmed. Operator needed NOW."
	post_health down "SSH terminal health unconfirmed after a failed update"
	die "rollback failed, SSH terminal health unconfirmed"
}

log "swapping $SERVICE to ${NEW_SHA:0:12} and restarting"
trap rollback HUP INT TERM
mv -f "$APP_BIN.new" "$APP_BIN"
service_healthy || rollback
trap - HUP INT TERM

log "post-swap smoke passed — deployed ${NEW_SHA:0:12}"
printf '%s\n' "$NEW_SHA" >"$SHA_FILE"
printf '%s\n' "$NEW_MANIFEST" >"$SOURCE_MANIFEST_FILE"
rm -f "$PREV_BIN"
alert "🚀 ssh-freshen: deployed ${NEW_SHA:0:12} to fluncle-ssh (apps/ssh rebuilt + swapped)"
post_health ok "rebuilt the SSH terminal from the latest apps/ssh"
exit 0
