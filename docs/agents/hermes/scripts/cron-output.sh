# shellcheck shell=bash

curl_config() {
	local key="$1" value="$2"
	value="${value//\\/\\\\}"
	value="${value//\"/\\\"}"
	value="${value//$'\n'/\\n}"
	value="${value//$'\r'/\\r}"
	value="${value//$'\t'/\\t}"
	printf '%s = "%s"\n' "$key" "$value"
}

_REBAKE_LOCK="$(dirname -- "${HOME:-/opt/data/home}")/rebake.lock"
_CRON_OUTPUT_REBAKE_ACTIVE=false
if [ -f "$_REBAKE_LOCK" ]; then
	if [ -n "$(find "$_REBAKE_LOCK" -mmin +45 2>/dev/null)" ]; then
		echo "stale rebake lock (>45 min) at ${_REBAKE_LOCK} — clearing and proceeding" >&2
		rm -f "$_REBAKE_LOCK" 2>/dev/null || true
	elif [ "${CRON_OUTPUT_REBAKE_MARKER_ONLY:-false}" = "true" ]; then
		_CRON_OUTPUT_REBAKE_ACTIVE=true
	else
		echo "rebake in progress (${_REBAKE_LOCK}) — skipping this tick; the next schedule reruns it"
		exit 0
	fi
fi

_cron_output_dir() {
	printf '%s' "${HEALTHCHECK_CRON_OUTPUT_DIR:-$(dirname -- "${HOME:-/opt/data/home}")/cron/output}"
}

CRON_OUTPUT_STDERR_DELIMITER='<!-- fluncle-cron-output: stderr tail -->'

CRON_OUTPUT_STDERR_LINES="${CRON_OUTPUT_STDERR_LINES:-200}"

RUN_EVENT_PATH='/api/v1/admin/telemetry/runs'

RUN_EVENT_TIMEOUT_SECS="${RUN_EVENT_TIMEOUT_SECS:-5}"
RUN_EVENT_FAILURE_REASON=""
_RUN_EVENT_RELEASE_FILE="$(dirname -- "${BASH_SOURCE[0]}")/../.hermes-baked-fp"

_run_event_json_string() {
	local s="${1:0:4000}"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\t'/\\t}"
	s="${s//$'\r'/\\r}"
	printf '%s' "$s" | tr -d '\000-\037'
}

_run_event_post() {
	local body="$1" status result=0
	status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$RUN_EVENT_TIMEOUT_SECS" \
		-X POST -H 'Content-Type: application/json' \
		--config - <<<"$(curl_config header "Authorization: Bearer ${token}")" \
		--data-binary "$body" "${base}${RUN_EVENT_PATH}" 2>/dev/null)" || result=$?
	if [ "$result" -eq 0 ]; then
		case "$status" in
			2??) return 0 ;;
			401 | 403 | 408 | 429)
				RUN_EVENT_FAILURE_REASON="http-${status}"
				return 3
				;;
			4??)
				RUN_EVENT_FAILURE_REASON="http-${status}"
				return 2
				;;
		esac
	fi
	RUN_EVENT_FAILURE_REASON="post-failed"
	return 1
}

_run_event_spool() (
	umask 077
	local spool="$1" body="$2" file old
	mkdir -p "$spool" && chmod 700 "$spool" || return 1
	exec 9>"${spool}/.lock"
	flock 9 || return 1
	file="$(mktemp "${spool}/$(date -u +%Y%m%d%H%M%S)-XXXXXXXX.json")" || return 1
	printf '%s' "$body" >"$file" || return 1
	while IFS= read -r old; do
		[ -n "$old" ] && rm -f -- "$old"
	done < <(find "$spool" -maxdepth 1 -name '*.json' -type f -printf '%T@ %p\n' | sort -rn | tail -n +201 | cut -d' ' -f2-)
)

_run_event_replay() (
	umask 077
	local spool="$1" file count=0
	[ -d "$spool" ] || return 0
	exec 9>"${spool}/.lock"
	flock -n 9 || return 0
	for file in "$spool"/*.json; do
		[ -f "$file" ] || continue
		[ "$count" -lt 20 ] || break
		count=$((count + 1))
		if _run_event_post "$(cat "$file")"; then
			rm -f -- "$file"
		else
			case "$RUN_EVENT_FAILURE_REASON" in
				http-400 | http-413 | http-422)
					rm -f -- "$file" || break
					printf 'run ledger: discarded spool file %s (%s)\n' "${file##*/}" "$RUN_EVENT_FAILURE_REASON" >&2
					;;
				*) break ;;
			esac
		fi
	done
)

record_run_event() {
	local unit="$1" started_at="$2" ended_at="$3" exit_code="$4" summary_raw="$5"
	local base token body spool release release_field="" result=0
	RUN_EVENT_FAILURE_REASON=""

	base="${FLUNCLE_API_BASE_URL-https://www.fluncle.com}"
	base="${base%/}"
	token="${FLUNCLE_API_TOKEN:-}"
	if [ -z "$token" ]; then
		RUN_EVENT_FAILURE_REASON="missing-token"
		return 1
	fi
	if [ -z "$base" ]; then
		RUN_EVENT_FAILURE_REASON="missing-base-url"
		return 1
	fi
	if ! command -v curl >/dev/null 2>&1; then
		RUN_EVENT_FAILURE_REASON="curl-unavailable"
		return 1
	fi
	spool="$(dirname -- "${HOME:-/opt/data/home}")/cron/run-event-spool"
	_run_event_replay "$spool"
	case "$exit_code" in '' | *[!0-9]*) exit_code=0 ;; esac
	if [ -r "$_RUN_EVENT_RELEASE_FILE" ] && release="$(cat -- "$_RUN_EVENT_RELEASE_FILE" 2>/dev/null)" &&
		[[ "$release" =~ ^[0-9a-f]{64}$ ]]; then
		release_field=",\"release\":\"$release\""
	fi
	body="$(printf '{"unit":"%s","started_at":"%s","ended_at":"%s","exit_code":%s,"summary_raw":"%s"%s}' \
		"$(_run_event_json_string "$unit")" \
		"$(_run_event_json_string "$started_at")" \
		"$(_run_event_json_string "$ended_at")" \
		"$exit_code" \
		"$(_run_event_json_string "$summary_raw")" \
		"$release_field")"
	_run_event_post "$body" || result=$?
	if [ "$result" -eq 1 ]; then
		sleep 1
		result=0
		_run_event_post "$body" || result=$?
	fi
	if [ "$result" -eq 1 ] || [ "$result" -eq 3 ]; then
		_run_event_spool "$spool" "$body" || RUN_EVENT_FAILURE_REASON="post-failed-spool-failed"
	fi
	[ "$result" -eq 0 ]
}

run_event_now() {
	date -u +%Y-%m-%dT%H:%M:%SZ
}

emit_cron_output() {
	local admission_skip=false job summary=""
	if [ "${1:-}" = "--admission-skip" ]; then
		admission_skip=true
		shift
		job="${1:-}"
		summary="${2:-}"
		shift 2
		if [ -z "$job" ] || [ -z "$summary" ] || [ "$#" -ne 0 ]; then
			echo 'usage: emit_cron_output --admission-skip <job> <summary>' >&2
			return 2
		fi
	else
		job="$1"
		shift
		if [ "${1:-}" = "--" ]; then
			shift
		fi
	fi

	if [ "$_CRON_OUTPUT_REBAKE_ACTIVE" = true ] && [ "$admission_skip" != true ]; then
		return 0
	fi

	local base marker tmp tmp_err tmp_rc rc=0
	local started_at ended_at summary_raw
	base="$(_cron_output_dir)/fluncle-${job}"
	mkdir -p "$base" 2>/dev/null || true
	tmp="$(mktemp 2>/dev/null || printf '/tmp/cron-%s.%s.out' "$job" "$$")"
	tmp_err="$(mktemp 2>/dev/null || printf '/tmp/cron-%s.%s.err' "$job" "$$")"
	tmp_rc="$(mktemp 2>/dev/null || printf '/tmp/cron-%s.%s.rc' "$job" "$$")"

	started_at="$(run_event_now)"
	if [ "$admission_skip" = true ]; then
		printf '%s\n' "$summary" >"$tmp"
		: >"$tmp_err"
		printf '0' >"$tmp_rc"
	else
		{
			set +e
			if [ -n "${OTEL_RESOURCE_ATTRIBUTES:-}" ]; then
				export OTEL_RESOURCE_ATTRIBUTES="${OTEL_RESOURCE_ATTRIBUTES},agent.role=${job}"
			fi
			"$@" >"$tmp"
			printf '%s' "$?" >"$tmp_rc"
		} 2>&1 | tee "$tmp_err" >&2
	fi
	ended_at="$(run_event_now)"

	rc="$(cat "$tmp_rc" 2>/dev/null || printf 0)"
	case "$rc" in '' | *[!0-9]*) rc=0 ;; esac

	marker="${base}/$(date -u +%Y-%m-%dT%H%M%SZ)-$$.md"
	{
		printf '# Cron Job: fluncle-%s\n\n' "$job"
		cat "$tmp"

		if [ -s "$tmp_err" ]; then
			printf '%s\n' "$CRON_OUTPUT_STDERR_DELIMITER"
			tail -n "$CRON_OUTPUT_STDERR_LINES" "$tmp_err" | sed 's/^/> /'
		fi
	} >"$marker" 2>/dev/null || true

	cat "$tmp" 2>/dev/null || true

	summary_raw="$(grep -v '^[[:space:]]*$' "$tmp" 2>/dev/null | tail -n 1 || true)"
	rm -f "$tmp" "$tmp_err" "$tmp_rc" 2>/dev/null || true
	if ! record_run_event "fluncle-${job}" "$started_at" "$ended_at" "$rc" "$summary_raw"; then
		printf 'run ledger: %s\n' "$RUN_EVENT_FAILURE_REASON" >&2
		printf '> run ledger: %s\n' "$RUN_EVENT_FAILURE_REASON" >>"$marker" 2>/dev/null || true
	fi

	# shellcheck disable=SC2012
	{ ls -1t "${base}"/*.md 2>/dev/null | tail -n +21 | while IFS= read -r old; do
		rm -f "$old" 2>/dev/null || true
	done; } || true

	return "$rc"
}

emit_admission_skip_output() {
	local job="$1" summary="$2"
	if [ "${CRON_OUTPUT_REBAKE_MARKER_ONLY:-false}" != "true" ]; then
		echo 'admission skip marker mode is not enabled' >&2
		return 2
	fi
	emit_cron_output --admission-skip "$job" "$summary"
}
