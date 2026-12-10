from __future__ import annotations

import re
import unicodedata

_VERSION_WORDS = {
    "remix", "rmx", "vip", "edit", "bootleg", "rework", "refix", "flip",
    "dub", "version", "mix", "instrumental", "extended", "remaster",
}

_NEUTRAL_DESCRIPTORS = {
    "original mix",
    "original",
    "extended mix",
    "original version",
}

_BARE_TRAILING_VERSION_WORDS = {
    "bootleg",
    "instrumental",
    "refix",
    "remaster",
    "remix",
    "rework",
    "rmx",
    "vip",
}

_DESCRIPTOR_TOKEN_SYNONYMS = {"rmx": "remix"}

_ARTIST_SPLIT = re.compile(r"\s*(?:,|&|/|\band\b|\bx\b|\bvs\b|\bversus\b|\bwith\b)\s*")
_FEAT_INLINE = re.compile(r"\b(?:feat|ft|featuring)\b\.?.*$", re.IGNORECASE)
_ARTIST_COUNTRY_QUALIFIER = re.compile(r"\s*\([A-Z]{2,3}\)\s*$")
_PUNCT = re.compile(r"[^a-z0-9 ]+")
_WS = re.compile(r"\s+")


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _fold(text: str) -> str:
    folded = _strip_accents(text).lower().replace("&", " and ")
    folded = _PUNCT.sub(" ", folded)
    return _WS.sub(" ", folded).strip()


def _normalize_artists(artists: object) -> frozenset[str]:
    if isinstance(artists, (list, tuple)):
        raw = ", ".join(str(a) for a in artists)
    else:
        raw = str(artists or "")

    raw = _FEAT_INLINE.sub("", raw)
    parts = _ARTIST_SPLIT.split(raw)
    names = {_fold(_ARTIST_COUNTRY_QUALIFIER.sub("", part)) for part in parts}
    return frozenset(name for name in names if name)


def _canonicalize_descriptor(descriptor: str) -> str:
    if not descriptor:
        return ""

    tokens = [_DESCRIPTOR_TOKEN_SYNONYMS.get(token, token) for token in descriptor.split()]
    if len(tokens) > 1 and tokens[-1] == "mix" and tokens[-2] in _VERSION_WORDS:
        tokens.pop()
    return " ".join(tokens)


def _split_title(title: str) -> tuple[str, str]:
    working = str(title or "")
    descriptor = ""

    for match in reversed(list(re.finditer(r"[\(\[]([^\)\]]*)[\)\]]", working))):
        inner = match.group(1)
        folded_inner = _fold(inner)

        if not folded_inner:
            working = working[: match.start()] + working[match.end():]
            continue

        if re.match(r"^(?:feat|ft|featuring)\b", folded_inner):
            working = working[: match.start()] + working[match.end():]
            continue

        tokens = set(folded_inner.split())

        if tokens & _VERSION_WORDS:
            if folded_inner not in _NEUTRAL_DESCRIPTORS:
                descriptor = folded_inner
            working = working[: match.start()] + working[match.end():]
        else:
            working = working[: match.start()] + working[match.end():]

    dash = re.search(r"\s[-–—]\s(.+)$", working)

    if dash:
        folded_suffix = _fold(dash.group(1))
        suffix_tokens = set(folded_suffix.split())

        if suffix_tokens & _VERSION_WORDS:
            if folded_suffix not in _NEUTRAL_DESCRIPTORS and not descriptor:
                descriptor = folded_suffix
            working = working[: dash.start()]

    working = _FEAT_INLINE.sub("", working)
    base = _fold(working)

    if not descriptor:
        tokens = base.split()
        if len(tokens) > 1 and tokens[-1] in _BARE_TRAILING_VERSION_WORDS:
            descriptor = tokens[-1]
            base = " ".join(tokens[:-1])

    return base, _canonicalize_descriptor(descriptor)


def match_key(artists: object, title: str) -> tuple[frozenset[str], str, str]:
    base, descriptor = _split_title(title)
    return (_normalize_artists(artists), base, descriptor)


_NEUTRAL_DESC_TOKENS = {"extended"}


def _core_artists(artist_set: frozenset[str], descriptor: str) -> frozenset[str]:
    desc_tokens = set(descriptor.split())
    return frozenset(
        a for a in artist_set if not (set(a.split()) and set(a.split()) <= desc_tokens)
    )


def tolerant_same_recording(
    key_a: tuple[frozenset[str], str, str],
    key_b: tuple[frozenset[str], str, str],
) -> bool:
    artists_a, base_a, desc_a = key_a
    artists_b, base_b, desc_b = key_b

    if base_a != base_b:
        return False
    if bool(desc_a) != bool(desc_b):
        return False
    core_a = _core_artists(artists_a, desc_a)
    core_b = _core_artists(artists_b, desc_b)
    if not core_a or not core_b:
        return False
    if not (core_a <= core_b or core_b <= core_a):
        return False

    desc_norm_a = frozenset(t for t in desc_a.split() if t not in _NEUTRAL_DESC_TOKENS)
    desc_norm_b = frozenset(t for t in desc_b.split() if t not in _NEUTRAL_DESC_TOKENS)
    return desc_norm_a == desc_norm_b
