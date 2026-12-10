#!/usr/bin/env python3

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

USER_AGENT = "fluncle-label-triage/1.0 (operator)"
MB_USER_AGENT = "FluncleLabelTriage/1.0 ( https://www.fluncle.com )"
MB_PACE_SECONDS = 1.2
RULE_LIMIT = 100
API_RETRIES = 4
API_RETRY_BACKOFF_SECONDS = 5
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)

BUCKETS = {
    "dnb": ("enabled", "block"),
    "not_dnb": ("disabled", None),
    "dnb_partial": (None, "allow"),
}

LABEL_SCOPED_VERDICTS = {"allow", "block"}



def api_base_url() -> str:
    return (os.environ.get("FLUNCLE_API_BASE_URL") or "https://www.fluncle.com").rstrip("/")


def api_token() -> str:
    token = os.environ.get("FLUNCLE_API_TOKEN")
    if token:
        return token
    ref = os.environ.get("FLUNCLE_API_TOKEN_REF")
    if not ref:
        sys.exit("apply-rulings: set FLUNCLE_API_TOKEN or FLUNCLE_API_TOKEN_REF")
    ref = ref if ref.startswith("op://") else f"op://{ref}"
    result = subprocess.run(["op", "read", "--no-newline", ref], capture_output=True, text=True)
    if result.returncode or not result.stdout:
        sys.exit(f"apply-rulings: could not read FLUNCLE_API_TOKEN_REF ({ref}) with op")
    return result.stdout


class Api:

    def __init__(self, dry_run: bool) -> None:
        self.dry_run = dry_run
        self.planned: list[tuple[str, str, object]] = []
        self.base = "" if dry_run else api_base_url()
        self.token = "" if dry_run else api_token()

    def call(self, method: str, path: str, body=None):
        if self.dry_run:
            self.planned.append((method, path, body))
            print(f"  WOULD {method} {path}" + (f"  {json.dumps(body)}" if body else ""))
            return 200, {"dryRun": True}

        req = urllib.request.Request(
            self.base + path,
            method=method,
            data=json.dumps(body).encode() if body else None,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
            },
        )
        last = ""
        for attempt in range(API_RETRIES):
            try:
                with urllib.request.urlopen(req, timeout=45) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                return e.code, e.read().decode()[:200]
            except OSError as e:
                last = str(e)[:200]
                time.sleep(API_RETRY_BACKOFF_SECONDS * (attempt + 1))
        return 0, f"network: {last}"


def musicbrainz(path: str):
    req = urllib.request.Request(
        "https://musicbrainz.org/ws/2/" + path,
        headers={"Accept": "application/json", "User-Agent": MB_USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]
    except OSError as e:
        return 0, str(e)[:200]
    finally:
        time.sleep(MB_PACE_SECONDS)



def normalize_rules(row: dict, want_verdict: str | None) -> tuple[list[dict], list[str]]:
    proposed = row.get("rules") or []
    kept: list[dict] = []
    notes: list[str] = []
    seen: set[str] = set()

    if proposed and want_verdict is None:
        return [], [f"REFUSED {row['slug']}: a not_dnb row may not carry artist rules"]

    for rule in proposed:
        mbid = str(rule.get("artistMbid") or "").strip()
        name = str(rule.get("artistName") or "").strip()
        verdict = rule.get("verdict")
        who = name or mbid or "<unnamed>"

        if not UUID_RE.match(mbid):
            notes.append(f"dropped {who}: artistMbid is not an MBID ({mbid!r})")
            continue
        if not name:
            notes.append(f"dropped {mbid}: blank artistName (the API rejects it)")
            continue
        if verdict not in LABEL_SCOPED_VERDICTS:
            return [], [
                f"REFUSED {row['slug']}: rule for {who} is {verdict!r}, which is not a "
                f"label-scoped verdict (the operator authors an unlisted ruling by hand, "
                f"globally, with `fluncle admin artists rule`)"
            ]
        if verdict != want_verdict:
            return [], [
                f"REFUSED {row['slug']}: rule for {who} is {verdict!r}, "
                f"but a {row['verdict']} row may carry only {want_verdict!r} rules"
            ]
        count = rule.get("firstCreditCount")
        if not isinstance(count, (int, float)) or count <= 0:
            notes.append(f"dropped {who}: inert — {count!r} first credits on the census")
            continue
        if mbid in seen:
            notes.append(f"dropped duplicate {who}: {mbid} already in this label's set")
            continue

        seen.add(mbid)
        kept.append({"artistMbid": mbid, "artistName": name, "verdict": verdict})

    if len(kept) > RULE_LIMIT:
        return [], [f"REFUSED {row['slug']}: {len(kept)} rules exceeds the API's {RULE_LIMIT}"]

    return kept, notes


def build_plan(triage: dict) -> tuple[list[dict], list[str]]:
    plan: list[dict] = []
    notes: list[str] = []

    for bucket, (seed_state, rule_verdict) in BUCKETS.items():
        for row in triage.get(bucket) or []:
            row = {**row, "verdict": bucket}
            rules, row_notes = normalize_rules(row, rule_verdict)
            refused = [n for n in row_notes if n.startswith("REFUSED")]
            notes.extend(row_notes)
            if refused:
                continue
            if bucket == "dnb_partial" and not rules:
                notes.append(
                    f"REFUSED {row['slug']}: dnb_partial with no applicable allow rule is just "
                    f"an undecided label — left undecided"
                )
                continue
            plan.append(
                {
                    "bucket": bucket,
                    "name": row.get("name", row["slug"]),
                    "rules": rules,
                    "seedState": seed_state,
                    "slug": row["slug"],
                }
            )

    if any(row.get("globalSuggestion") for bucket in BUCKETS for row in triage.get(bucket) or []):
        notes.append(
            "NOTE global-rule suggestions are present in the staged file and are NOT applied — "
            "the operator authors globals with `fluncle admin artists rule`"
        )

    return plan, notes


def write_row(api: Api, entry: dict, label_id: str) -> tuple[bool, str]:
    if entry["seedState"]:
        code, res = api.call(
            "PATCH", f"/api/v1/admin/labels/{label_id}", {"seedState": entry["seedState"]}
        )
        got = (res.get("label") or {}).get("seedState") if isinstance(res, dict) else None
        if api.dry_run:
            got = entry["seedState"]
        if code != 200 or got != entry["seedState"]:
            return False, f"PATCH {code} {str(res)[:90]}"

    if entry["rules"]:
        code, res = api.call(
            "PUT",
            f"/api/v1/admin/labels/{label_id}/artists",
            {"rules": entry["rules"], "source": "triage"},
        )
        written = len(res.get("rules") or []) if isinstance(res, dict) else 0
        if api.dry_run:
            written = len(entry["rules"])
        if code != 200 or written != len(entry["rules"]):
            return False, f"PUT {code} {str(res)[:90]}"

    return True, f"{entry['seedState'] or 'undecided (unchanged)'} + {len(entry['rules'])} rule(s)"



def load_live(api: Api, args) -> dict[str, str]:
    if api.dry_run:
        if not os.path.exists(args.live_file):
            raise SystemExit(
                f"--dry-run needs {args.live_file}: a fixture of the server's undecided list, "
                f'either [{{"slug": …, "id": …}}] or {{"labels": [...]}}'
            )
        raw = json.load(open(args.live_file))
    else:
        status, raw = api.call("GET", "/api/v1/admin/labels?seedState=undecided")
        assert status == 200, f"list failed: {status} {raw}"

    rows = raw["labels"] if isinstance(raw, dict) else raw
    return {r["slug"]: r["id"] for r in rows}


def label_scope_stamp(api: Api, label_id: str, seed_state: str) -> str | None:
    code, raw = api.call("GET", f"/api/v1/admin/labels?seedState={seed_state}")
    if code != 200 or not isinstance(raw, dict):
        return None
    for row in raw.get("labels") or []:
        if row["id"] == label_id:
            return row.get("scopeChangedAt")
    return None


def run_apply(api: Api, args) -> int:
    undecided = load_live(api, args)
    print(f"server says undecided: {len(undecided)}")

    triage = json.load(open(args.triage_file))
    plan, notes = build_plan(triage)
    for note in notes:
        print(f"  {note}")

    missing = [e["slug"] for e in plan if e["slug"] not in undecided]
    if missing:
        print(f"SKIPPING {len(missing)} no longer undecided: {missing[:5]}")
    plan = [e for e in plan if e["slug"] in undecided]

    unclear = {r["slug"] for r in triage.get("unclear") or []}
    assert not (unclear & {e["slug"] for e in plan}), "unclear leaked into the plan"

    enables = sum(1 for e in plan if e["seedState"] == "enabled")
    disables = sum(1 for e in plan if e["seedState"] == "disabled")
    partials = sum(1 for e in plan if e["bucket"] == "dnb_partial")
    rules = sum(len(e["rules"]) for e in plan)
    print(
        f"plan: {enables} enable, {disables} disable, {partials} rules-only (seed state untouched), "
        f"{rules} artist rule(s), {len(unclear)} left undecided"
    )

    if not plan:
        print("nothing to apply")
        return 0

    if args.mode == "pilot":
        entry = next((e for e in plan if e["rules"]), plan[0])
        label_id = undecided[entry["slug"]]
        print(f"\nPILOT -> {entry['name']} ({entry['slug']}) => {entry['bucket']}")
        before = None if api.dry_run else label_scope_stamp(api, label_id, "undecided")
        ok, detail = write_row(api, entry, label_id)
        print(f"  wrote: {detail}" if ok else f"  FAILED: {detail}")
        if not ok:
            return 1
        if api.dry_run:
            return 0

        code, res = api.call("GET", f"/api/v1/admin/labels/{label_id}/artists")
        live_rules = res.get("rules") or [] if isinstance(res, dict) else []
        want = {(r["artistMbid"], r["verdict"]) for r in entry["rules"]}
        got = {(r["artistMbid"], r["verdict"]) for r in live_rules}
        print(f"  rules round-trip: GET {code}, {len(live_rules)} on the server")
        for rule in live_rules:
            print(f"    {rule['verdict']:5} {rule['artistName']} ({rule['artistMbid']})")
        after = label_scope_stamp(api, label_id, entry["seedState"] or "undecided")
        print(f"  scopeChangedAt: {before} -> {after}")

        if want != got:
            print("  MISMATCH: the server's rule set is not what was sent")
            return 1
        if entry["rules"] and (after is None or after == before):
            print("  scopeChangedAt did not move — the re-walk was not armed")
            return 1
        return 0

    ok = fail = 0
    failures = []
    for i, entry in enumerate(plan, 1):
        succeeded, detail = write_row(api, entry, undecided[entry["slug"]])
        if succeeded:
            ok += 1
        else:
            fail += 1
            failures.append((entry["slug"], detail))
        if i % 25 == 0 or i == len(plan):
            print(f"  {i}/{len(plan)}  ok={ok} fail={fail}")
        if not api.dry_run:
            time.sleep(0.12)

    print(f"\nDONE ok={ok} fail={fail}")
    for f in failures[:10]:
        print("  FAILED", f)
    return 1 if fail else 0


def load_rescope_rules(api: Api, args) -> list[dict]:
    if os.path.exists(args.rules_file):
        rows = json.load(open(args.rules_file))
        print(f"rescope worklist: {len(rows)} rule(s) from {args.rules_file}")
        return rows

    print(f"{args.rules_file} not found — walking the API instead")
    rows: list[dict] = []
    code, raw = api.call("GET", "/api/v1/admin/artist-rules")
    if code == 200 and isinstance(raw, dict):
        for rule in raw.get("rules") or []:
            rows.append({**rule, "label_id": None, "label_name": None})

    for seed_state in ("enabled", "disabled"):
        code, raw = api.call("GET", f"/api/v1/admin/labels?seedState={seed_state}")
        if code != 200 or not isinstance(raw, dict):
            continue
        armed = [row for row in raw.get("labels") or [] if row.get("scopeChangedAt")]
        print(f"  {seed_state}: {len(armed)} armed label(s) to read")
        for label in armed[: args.limit]:
            code, res = api.call("GET", f"/api/v1/admin/labels/{label['id']}/artists")
            if code != 200 or not isinstance(res, dict):
                continue
            for rule in res.get("rules") or []:
                rows.append({**rule, "label_id": label["id"], "label_name": label["name"]})

    print(f"rescope worklist: {len(rows)} rule(s) from the API")
    return rows


def run_rescope(api: Api, args) -> int:
    rows = load_rescope_rules(api, args)
    if not rows:
        print("no rules to re-check")
        return 0

    def field(rule, snake, camel):
        return rule.get(snake, rule.get(camel))

    sweep_checked_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    drift = []
    stamp_failures = []
    checked = ok = 0
    for rule in rows:
        rule_id = field(rule, "id", "id")
        mbid = field(rule, "artist_mbid", "artistMbid")
        name = field(rule, "artist_name", "artistName") or ""
        scope = rule.get("label_name") or rule.get("label_slug") or "GLOBAL"
        if not mbid:
            continue
        checked += 1
        if api.dry_run:
            print(f"  WOULD GET musicbrainz artist/{mbid} for {scope} | {name}")
            stamp_body = {"checkedAt": sweep_checked_at}
            ok += 1
        else:
            status, payload = musicbrainz(f"artist/{urllib.parse.quote(mbid)}?fmt=json")
            stamp_body = {"checkedAt": sweep_checked_at}
            if status == 404 or status == 410:
                drift.append(("GONE", scope, name, mbid, f"MusicBrainz {status}"))
                stamp_body.update({"resolvedMbid": None, "resolvedName": None})
            elif status != 200 or not isinstance(payload, dict):
                drift.append(("UNREACHABLE", scope, name, mbid, f"{status} {str(payload)[:60]}"))
            else:
                returned = payload.get("id")
                resolved_name = payload.get("name")
                stamp_body.update(
                    {
                        "resolvedMbid": returned if isinstance(returned, str) else None,
                        "resolvedName": resolved_name if isinstance(resolved_name, str) else None,
                    }
                )
                if returned and returned != mbid:
                    drift.append(
                        ("MERGED", scope, name, mbid, f"MusicBrainz now answers as {returned}")
                    )
                elif resolved_name and resolved_name != name:
                    drift.append(
                        ("RENAMED", scope, name, mbid, f"MusicBrainz calls it {resolved_name!r}")
                    )
                else:
                    ok += 1

        if not rule_id:
            stamp_failures.append((scope, name, mbid, "rule id missing from worklist"))
            continue
        patch_code, patch_payload = api.call(
            "PATCH", f"/api/v1/admin/artist-rules/{rule_id}", stamp_body
        )
        if patch_code != 200:
            stamp_failures.append(
                (scope, name, mbid, f"PATCH {patch_code} {str(patch_payload)[:90]}")
            )

    print(f"\nrescope: {checked} rule(s) checked — {ok} clean, {len(drift)} needing a look")
    for kind, scope, name, mbid, detail in drift:
        print(f"  {kind:11} {scope} | {name} ({mbid}) — {detail}")
    if stamp_failures:
        print(f"\nstamp failures: {len(stamp_failures)}")
        for scope, name, mbid, detail in stamp_failures[:10]:
            print(f"  FAILED {scope} | {name} ({mbid}) — {detail}")
    if drift:
        json.dump(
            [
                {"detail": d, "kind": k, "mbid": m, "name": n, "scope": s}
                for k, s, n, m, d in drift
            ],
            open(args.report_file, "w"),
            indent=2,
        )
        print(f"\nwrote {args.report_file}")
        print(
            "NOT auto-fixed by design. A drifted rule is re-authored by the operator "
            "(`fluncle admin labels artists <slug> --replace --rules-file …`, which also re-arms "
            "that label's crawl scope). The audit-only PATCH stamps what MusicBrainz observed."
        )
    return 1 if stamp_failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Apply a label-triage round's operator-RATIFIED rulings (fluncle-label-triage skill, step 4).")
    parser.add_argument("mode", choices=["pilot", "apply", "rescope"], nargs="?", default="pilot")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print the planned HTTP calls and make none; needs no credentials",
    )
    parser.add_argument("--triage-file", default="label-triage.json", help="the staged verdicts")
    parser.add_argument(
        "--live-file",
        default="live-labels.json",
        help="dry-run only: a fixture standing in for the server's undecided list",
    )
    parser.add_argument(
        "--rules-file",
        default="calib-rules.json",
        help="rescope: the existing-rule worklist (pull-undecided.sh writes it)",
    )
    parser.add_argument("--report-file", default="rescope-drift.json", help="rescope: the report")
    parser.add_argument(
        "--limit", type=int, default=500, help="rescope: max armed labels to read per seed state"
    )
    args = parser.parse_args()

    api = Api(args.dry_run)
    if args.mode == "rescope":
        return run_rescope(api, args)
    return run_apply(api, args)


if __name__ == "__main__":
    sys.exit(main())
