# /// script
# requires-python = ">=3.10"
# dependencies = ["pyrekordbox>=0.4"]
# ///

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field

sys.path.insert(0, os.path.dirname(__file__))

from _matching import (  # noqa: E402
    _fold,
    _normalize_artists,
    match_key,
    tolerant_same_recording,
)



def die(message: str, hint: str | None = None) -> None:
    print(f"error: {message}", file=sys.stderr)
    if hint:
        print(f"  → {hint}", file=sys.stderr)
    raise SystemExit(1)


def open_db(db_path: str | None):
    try:
        from pyrekordbox import Rekordbox6Database
    except ImportError:
        die(
            "pyrekordbox is not installed",
            "run via `uv run` so the inline dependency is provided",
        )

    try:
        return Rekordbox6Database(path=db_path) if db_path else Rekordbox6Database()
    except Exception as exc:  # noqa: BLE001
        msg = str(exc).lower()
        if "key" in msg:
            die(
                "auto-extraction of the Rekordbox SQLCipher key failed",
                "make sure Rekordbox is installed; if it still fails, cache the key manually:"
                " from pyrekordbox.config import write_db6_key_cache; write_db6_key_cache('<key>')"
                " (python -m pyrekordbox download-key was removed upstream)",
            )
        if "locked" in msg or "running" in msg:
            die("the Rekordbox database is locked", "quit Rekordbox fully, then retry")
        die(f"could not open the Rekordbox database: {exc}")



def live_sessions(db) -> list:
    sessions = [
        h
        for h in db.get_history()
        if getattr(h, "Attribute", 0) != 1 and getattr(h, "rb_local_deleted", 0) == 0
    ]
    sessions.sort(key=lambda h: str(getattr(h, "DateCreated", "") or ""), reverse=True)
    return sessions


def _content_for_song(song) -> object:
    return song.Content


def _artist_str(content) -> str:
    return (
        getattr(getattr(content, "Artist", None), "Name", None)
        or getattr(content, "ArtistName", None)
        or ""
    )


def _bpm_float(content) -> float | None:
    raw = getattr(content, "BPM", None)
    if raw is None:
        return None
    try:
        return int(raw) / 100
    except (TypeError, ValueError):
        return None


def _key_str(content) -> str | None:
    key_obj = getattr(content, "Key", None)
    return getattr(key_obj, "ScaleName", None) if key_obj else None


def session_rows(db, session) -> list[dict]:
    songs = [
        s
        for s in db.get_history_songs(HistoryID=session.ID)
        if getattr(s, "rb_local_deleted", 0) == 0
    ]
    songs.sort(key=lambda s: s.TrackNo)

    rows: list[dict] = []
    for song in songs:
        content = _content_for_song(song)
        created = getattr(song, "created_at", None)
        rows.append(
            {
                "track_no": song.TrackNo,
                "artist": str(_artist_str(content)),
                "title": str(getattr(content, "Title", None) or ""),
                "key": _key_str(content),
                "bpm": _bpm_float(content),
                "load_time": str(created) if created else None,
            }
        )
    return rows



def fetch_fluncle_catalogue(fluncle_bin: str) -> list[dict]:
    cmd = [fluncle_bin, "admin", "tracks", "list", "--all", "--json"]
    with tempfile.TemporaryFile("w+b") as out:
        try:
            subprocess.run(cmd, stdout=out, stderr=subprocess.PIPE, text=True, check=True)
        except FileNotFoundError:
            die(
                f"`{fluncle_bin}` not found on PATH",
                "install the fluncle CLI or pass --fluncle-bin",
            )
        except subprocess.CalledProcessError as exc:
            die(f"`fluncle admin tracks list` failed: {(exc.stderr or '').strip() or exc}")
        out.seek(0)
        raw = out.read().decode("utf-8")

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        die("could not parse `fluncle admin tracks list --json` output")

    tracks = payload.get("tracks", []) if isinstance(payload, dict) else []
    return [t for t in tracks if isinstance(t, dict) and t.get("type") != "mixtape"]



@dataclass
class Cue:

    track_no: int
    artist: str
    title: str
    finding_id: str | None
    artists_text: str
    title_text: str
    position: int
    match_bucket: str
    flagged_reason: str | None = None
    flag_detail: str | None = None
    fuzzy: bool = False
    load_time: str | None = None

    def to_cue_dict(self) -> dict:
        d: dict = {
            "artistsText": self.artists_text,
            "titleText": self.title_text,
            "position": self.position,
        }
        if self.finding_id is not None:
            d["findingId"] = self.finding_id
        return d


def build_catalogue_index(fluncle_tracks: list[dict]) -> dict[tuple, list[dict]]:
    index: dict[tuple, list[dict]] = {}
    for track in fluncle_tracks:
        key = match_key(track.get("artists", []), track.get("title", ""))
        index.setdefault(key, []).append(track)
    return index


def derive_cues(rows: list[dict], catalogue_index: dict[tuple, list[dict]]) -> list[Cue]:
    cues: list[Cue] = []
    for row in rows:
        identity = match_key(row["artist"], row["title"])
        candidates = catalogue_index.get(identity, [])
        fuzzy = False

        if not candidates:
            fallback: list[dict] = []
            for key, findings in catalogue_index.items():
                if tolerant_same_recording(identity, key):
                    fallback.extend(findings)
            candidates = fallback
            fuzzy = bool(fallback)

        artist_str = row["artist"]
        title_str = row["title"]

        if not candidates:
            cues.append(
                Cue(
                    track_no=row["track_no"],
                    artist=artist_str,
                    title=title_str,
                    finding_id=None,
                    artists_text=artist_str,
                    title_text=title_str,
                    position=0,
                    match_bucket="unmatched",
                    load_time=row.get("load_time"),
                )
            )
        elif len(candidates) == 1:
            finding = candidates[0]
            artists_text = ", ".join(str(a) for a in finding.get("artists", [artist_str]))
            cues.append(
                Cue(
                    track_no=row["track_no"],
                    artist=artist_str,
                    title=title_str,
                    finding_id=str(finding.get("trackId", "")),
                    artists_text=artists_text,
                    title_text=str(finding.get("title", title_str)),
                    position=0,
                    match_bucket="matched",
                    fuzzy=fuzzy,
                    load_time=row.get("load_time"),
                )
            )
        else:
            ids = ", ".join(str(f.get("trackId", "?")) for f in candidates)
            cues.append(
                Cue(
                    track_no=row["track_no"],
                    artist=artist_str,
                    title=title_str,
                    finding_id=None,
                    artists_text=artist_str,
                    title_text=title_str,
                    position=0,
                    match_bucket="ambiguous",
                    flag_detail=ids,
                    load_time=row.get("load_time"),
                )
            )
    return cues


def prune_consecutive_and_flag_repeats(cues: list[Cue]) -> list[Cue]:
    pruned: list[Cue] = []
    for cue in cues:
        cue_identity = match_key(cue.artists_text, cue.title_text)
        if pruned and match_key(pruned[-1].artists_text, pruned[-1].title_text) == cue_identity:
            continue
        pruned.append(cue)

    seen: dict[tuple, int] = {}
    for cue in pruned:
        k = match_key(cue.artists_text, cue.title_text)
        seen[k] = seen.get(k, 0) + 1
    repeat_identities = {k for k, count in seen.items() if count > 1}

    for cue in pruned:
        if match_key(cue.artists_text, cue.title_text) in repeat_identities:
            cue.flagged_reason = "repeat"

    for i, cue in enumerate(pruned):
        cue.position = i + 1

    return pruned



def write_cues(fluncle_bin: str, recording_id: str, cues: list[Cue]) -> dict:
    cue_array = [c.to_cue_dict() for c in cues]

    with tempfile.NamedTemporaryFile(
        mode="w", suffix=".json", delete=False, encoding="utf-8"
    ) as f:
        json.dump(cue_array, f, ensure_ascii=False)
        tmp_path = f.name

    try:
        cmd = [
            fluncle_bin,
            "admin",
            "recordings",
            "replace-cues",
            recording_id,
            "--cues-file",
            tmp_path,
            "--json",
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, check=True)
        return json.loads(result.stdout)
    except subprocess.CalledProcessError as exc:
        die(
            f"`fluncle admin recordings replace-cues` failed: {exc.stderr.strip() or exc}"
        )
    finally:
        os.unlink(tmp_path)

    return {}


def parse_window_bound(raw: str, what: str):
    from datetime import datetime

    text = raw.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            pass
    for fmt in ("%H:%M:%S", "%H:%M"):
        try:
            return datetime.strptime(text, fmt).time()
        except ValueError:
            pass
    die(f"could not read --{what} {raw!r}",
        "use 'YYYY-MM-DD HH:MM', 'YYYY-MM-DD', or a bare 'HH:MM'")


def filter_rows_by_window(rows: list[dict], since, until) -> list[dict]:
    from datetime import datetime, time as _time

    if since is None and until is None:
        return rows

    day = None
    for row in rows:
        if row.get("load_time"):
            try:
                day = datetime.fromisoformat(str(row["load_time"])).date()
                break
            except ValueError:
                continue
    if day is None:
        die("this session carries no load times — the --since/--until window cannot be applied")

    def bind(bound):
        if bound is None:
            return None
        return datetime.combine(day, bound) if isinstance(bound, _time) else bound

    lo, hi = bind(since), bind(until)
    kept: list[dict] = []
    for row in rows:
        stamp = row.get("load_time")
        if not stamp:
            continue
        try:
            when = datetime.fromisoformat(str(stamp))
        except ValueError:
            continue
        if lo is not None and when < lo:
            continue
        if hi is not None and when > hi:
            continue
        kept.append(row)
    return kept



def main() -> None:
    parser = argparse.ArgumentParser(
        description="Derive a recording's cue tracklist from a Rekordbox session."
    )
    parser.add_argument(
        "--session",
        help="Pick a session by a substring of its name (default: latest session)",
    )
    parser.add_argument(
        "--list",
        dest="list_sessions",
        action="store_true",
        help="List available sessions and exit",
    )
    parser.add_argument(
        "--since",
        help="Keep only tracks loaded at or after this time "
        "('YYYY-MM-DD HH:MM' or a bare 'HH:MM' on the session's day)",
    )
    parser.add_argument(
        "--until",
        help="Keep only tracks loaded at or before this time (same formats as --since)",
    )
    parser.add_argument("--db", help="Path to the Rekordbox master.db (default: auto-detect)")
    parser.add_argument(
        "--fluncle-bin",
        default="fluncle",
        help="The fluncle CLI to shell out to (default: fluncle)",
    )
    parser.add_argument(
        "--json",
        dest="json_out",
        action="store_true",
        help="Emit structured JSON",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Propose cues only, write nothing (the DEFAULT)",
    )
    mode.add_argument(
        "--apply",
        metavar="RECORDING_ID",
        help="Write the derived cues to this recording via replace-cues",
    )
    args = parser.parse_args()

    db = open_db(args.db)
    sessions = live_sessions(db)

    if not sessions:
        die("no history sessions found in the Rekordbox database")

    if args.list_sessions:
        for s in sessions:
            count = db.get_history_songs(HistoryID=s.ID).count()
            date_str = str(getattr(s, "DateCreated", "")).ljust(26)
            print(f"{date_str} {count:>3} tracks  {s.Name}")
        return

    if args.session:
        needle = args.session.lower()
        session = next(
            (s for s in sessions if needle in (s.Name or "").lower()), None
        )
        if not session:
            die(f"no session matching {args.session!r}", "see `--list` for available sessions")
    else:
        session = sessions[0]

    rows = session_rows(db, session)

    if not rows:
        die(f"no tracks in session {session.Name!r}")

    since = parse_window_bound(args.since, "since") if args.since else None
    until = parse_window_bound(args.until, "until") if args.until else None
    n_before_window = len(rows)
    rows = filter_rows_by_window(rows, since, until)
    if not rows:
        die("no tracks fall inside the given --since/--until window")

    catalogue = fetch_fluncle_catalogue(args.fluncle_bin)
    index = build_catalogue_index(catalogue)
    raw_cues = derive_cues(rows, index)
    cues = prune_consecutive_and_flag_repeats(raw_cues)

    n_input = len(rows)
    n_pruned = n_input - len(cues)
    n_matched = sum(1 for c in cues if c.match_bucket == "matched")
    n_ambiguous = sum(1 for c in cues if c.match_bucket == "ambiguous")
    n_unmatched = sum(1 for c in cues if c.match_bucket == "unmatched")
    n_repeats = sum(1 for c in cues if c.flagged_reason == "repeat")
    n_fuzzy = sum(1 for c in cues if c.fuzzy)

    applied: dict = {}
    if args.apply:
        applied = write_cues(args.fluncle_bin, args.apply, cues)

    if args.json_out:
        print(
            json.dumps(
                {
                    "mode": "apply" if args.apply else "dry-run",
                    "session": session.Name,
                    "sessionRows": n_before_window,
                    "inputRows": n_input,
                    "prunedConsecutive": n_pruned,
                    "cues": [
                        {
                            **c.to_cue_dict(),
                            "matchBucket": c.match_bucket,
                            "flaggedReason": c.flagged_reason,
                            "flagDetail": c.flag_detail,
                            "fuzzy": c.fuzzy,
                            "loadTime": c.load_time,
                        }
                        for c in cues
                    ],
                    "counts": {
                        "matched": n_matched,
                        "ambiguous": n_ambiguous,
                        "unmatched": n_unmatched,
                        "repeats": n_repeats,
                        "fuzzy": n_fuzzy,
                    },
                    "applied": applied,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    print(f"Session: {session.Name}")
    if since or until:
        print(
            f"  Window: {args.since or '—'} → {args.until or '—'}  "
            f"|  {n_input} of {n_before_window} session rows"
        )
    print(
        f"  Input rows: {n_input}  |  consecutive-pruned: {n_pruned}  |  "
        f"output cues: {len(cues)}\n"
    )

    w = max((len(c.artists_text) + len(c.title_text) + 3) for c in cues) if cues else 40

    for cue in cues:
        label = f"{cue.artists_text} — {cue.title_text}"
        flag = ""
        if cue.flagged_reason:
            flag += f"  [{cue.flagged_reason.upper()}]"
        if cue.fuzzy:
            flag += "  [FUZZY — verify remix credit]"
        if cue.match_bucket == "ambiguous":
            flag += f"  [AMBIGUOUS: {cue.flag_detail}]"
        elif cue.match_bucket == "unmatched":
            flag += "  [UNMATCHED — findingId=null]"
        bucket_mark = "≈" if cue.fuzzy else "✓" if cue.match_bucket == "matched" else "?"
        clock = (str(cue.load_time)[11:16] + "  ") if cue.load_time else ""
        print(f"  {cue.position:>2}. {clock}{bucket_mark} {label:<{w}}{flag}")

    print(
        f"\n  Matched: {n_matched} (fuzzy: {n_fuzzy})  Ambiguous: {n_ambiguous}  "
        f"Unmatched: {n_unmatched}  Repeats flagged: {n_repeats}"
    )

    if args.apply:
        print(f"\n  Wrote {len(cues)} cues → recording {args.apply}")
        print(f"  startMs is absent — mark each mix-in on the Studio cue rail.")
    else:
        print(
            "\n  DRY RUN — nothing written.  "
            "Re-run with --apply <recordingId> to write the cues above."
        )


if __name__ == "__main__":
    main()
