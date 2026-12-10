from __future__ import annotations

from urllib.parse import quote


def format_artists(artists: list[str]) -> str:
    return ", ".join(artists)


def track_label(artists: list[str], title: str) -> str:
    return f"{format_artists(artists)} — {title}"


def beatport_search_links(cues: list[dict]) -> list[str]:
    urls: list[str] = []
    for cue in cues:
        artists: list[str] = cue.get("artists", [])
        title: str = cue.get("title", "")
        q = quote(f"{format_artists(artists)} {title}")
        urls.append(f"https://www.beatport.com/search?q={q}")
    return urls


def m3u8(cues: list[dict], title: str | None = None) -> str:
    lines: list[str] = ["#EXTM3U"]
    if title:
        lines.append(f"#PLAYLIST:{title}")
    for cue in cues:
        artists: list[str] = cue.get("artists", [])
        t: str = cue.get("title", "")
        lines.append(f"#EXTINF:-1,{track_label(artists, t)}")
    return "\n".join(lines)


def checklist(cues: list[dict]) -> str:
    return "\n".join(
        f"{i + 1}. {track_label(cue.get('artists', []), cue.get('title', ''))}"
        for i, cue in enumerate(cues)
    )
