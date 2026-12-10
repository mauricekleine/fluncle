# /// script
# requires-python = ">=3.10"
# dependencies = ["pyrekordbox>=0.4"]
# ///

from __future__ import annotations

import argparse
import json
import sys


def die(message: str, hint: str | None = None) -> "None":
    print(f"error: {message}", file=sys.stderr)
    if hint:
        print(f"  → {hint}", file=sys.stderr)
    raise SystemExit(1)


def open_db(db_path: str | None):
    try:
        from pyrekordbox import Rekordbox6Database
    except ImportError:
        die("pyrekordbox is not installed", "run via `uv run` so the inline dependency is provided")

    try:
        return Rekordbox6Database(path=db_path) if db_path else Rekordbox6Database()
    except Exception as exc:  # noqa: BLE001 — surface pyrekordbox's own message verbatim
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


def track_label(song) -> str:
    content = song.Content
    title = getattr(content, "Title", None) or "?"
    artist = getattr(getattr(content, "Artist", None), "Name", None) or getattr(
        content, "ArtistName", None
    ) or "?"
    return f"{artist} — {title}"


def track_key(song) -> "str | None":
    key = getattr(song.Content, "Key", None)
    return getattr(key, "ScaleName", None) if key is not None else None


def track_bpm(song) -> "float | None":
    raw = getattr(song.Content, "BPM", None)
    if not raw:
        return None
    value = float(raw)
    return round(value / 100, 2) if value >= 1000 else round(value, 2)


def extract(song):
    created = getattr(song, "created_at", None)
    return {
        "track_no": song.TrackNo,
        "label": track_label(song),
        "key": track_key(song),
        "bpm": track_bpm(song),
        "load_time": str(created) if created else None,
    }


def session_tracklist(db, session) -> list[dict]:
    songs = [
        s
        for s in db.get_history_songs(HistoryID=session.ID)
        if getattr(s, "rb_local_deleted", 0) == 0
    ]
    songs.sort(key=lambda s: s.TrackNo)
    rows = [extract(s) for s in songs]

    seen: dict[str, int] = {}
    for row in rows:
        seen[row["label"]] = seen.get(row["label"], 0) + 1
    for row in rows:
        row["duplicate"] = seen[row["label"]] > 1

    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract a mixtape's ordered tracklist from Rekordbox history.")
    parser.add_argument("--session", help="pick a session by a substring of its name (default: latest)")
    parser.add_argument("--list", action="store_true", dest="list_sessions", help="list sessions and exit")
    parser.add_argument("--db", help="path to the Rekordbox master.db (default: auto-detect)")
    out = parser.add_mutually_exclusive_group()
    out.add_argument("--json", action="store_true", help="emit structured JSON")
    out.add_argument("--plain", action="store_true", help="emit only 'Artist — Title' lines")
    args = parser.parse_args()

    db = open_db(args.db)
    sessions = live_sessions(db)
    if not sessions:
        die("no history sessions found in the Rekordbox database")

    if args.list_sessions:
        for s in sessions:
            count = db.get_history_songs(HistoryID=s.ID).count()
            print(f"{str(getattr(s, 'DateCreated', '')):<26} {count:>3} tracks  {s.Name}")
        return

    if args.session:
        needle = args.session.lower()
        match = next((s for s in sessions if needle in (s.Name or "").lower()), None)
        if not match:
            die(f"no session matching {args.session!r}", "see `--list` for available sessions")
        session = match
    else:
        session = sessions[0]

    rows = session_tracklist(db, session)

    if args.json:
        print(json.dumps({"session": session.Name, "tracks": rows}, ensure_ascii=False, indent=2))
        return

    if args.plain:
        for row in rows:
            print(row["label"])
        return

    print(f"Session: {session.Name}  ({len(rows)} rows in load order)\n")
    width = max((len(r["label"]) for r in rows), default=0)
    for i, row in enumerate(rows, 1):
        flag = "  DUP" if row["duplicate"] else ""
        load = f"  (loaded {row['load_time'][11:19]})" if row["load_time"] else ""
        key = row["key"] or "—"
        bpm = f"{row['bpm']:g}" if row["bpm"] is not None else "—"
        meta = f"  [{key:>3} {bpm:>6}]"
        print(f"{i:>2}. {row['label']:<{width}}{meta}{flag}{load}")
    if any(r["duplicate"] for r in rows):
        print("\nDUP = this track appears more than once (a pre-load or re-load). Prune the spurious row by hand.")
    print("\nLoad times are deck-load times, NOT mix-in cues — reference only. See the script header.")


if __name__ == "__main__":
    main()
