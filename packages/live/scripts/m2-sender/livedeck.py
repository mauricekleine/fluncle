# /// script
# requires-python = ">=3.10"
# ///

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

MIDI_MAX = 127

LOW_FULL = 35

DECK_LEFT = 1
DECK_RIGHT = 2

DEFAULT_FLOOR = 0.12
DEFAULT_MARGIN = 0.15
DEFAULT_DEBOUNCE_S = 0.3

NEUTRAL = 64
CROSSFADER_CENTRE = 64


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


DEFAULT_PREREAD_MAX_AGE_S = 5.0


def select_cached_identity(
    cache: dict[int, tuple[object, float]],
    deck: int,
    now: float,
    max_age_s: float = DEFAULT_PREREAD_MAX_AGE_S,
) -> Optional[object]:
    entry = cache.get(deck)
    if entry is None:
        return None
    identity, read_at = entry
    if now - read_at > max_age_s:
        return None
    return identity


@dataclass
class DeckControls:

    fader: int = 0
    low: int = NEUTRAL
    mid: int = NEUTRAL
    high: int = NEUTRAL
    trim: int = NEUTRAL


def crossfader_gain(deck: int, xfader: int) -> float:
    t = clamp(xfader / MIDI_MAX, 0.0, 1.0)
    if deck == DECK_LEFT:
        return 1.0 - t
    if deck == DECK_RIGHT:
        return t
    return 1.0


def audible(fader: int, low: int, xf_gain: float) -> float:
    fader_gain = clamp(fader / MIDI_MAX, 0.0, 1.0)
    bass = min(1.0, max(0.0, low) / LOW_FULL)
    return fader_gain * bass * clamp(xf_gain, 0.0, 1.0)


@dataclass
class LiveDeckSelector:

    floor: float = DEFAULT_FLOOR
    margin: float = DEFAULT_MARGIN
    debounce_s: float = DEFAULT_DEBOUNCE_S

    live: Optional[int] = field(default=None, init=False)
    _pending: Optional[int] = field(default=None, init=False)
    _pending_since: Optional[float] = field(default=None, init=False)

    def _clear_pending(self) -> None:
        self._pending = None
        self._pending_since = None

    @property
    def pending(self) -> Optional[int]:
        return self._pending

    def scores(self, decks: dict[int, DeckControls], xfader: int) -> dict[int, float]:
        return {
            deck: audible(dc.fader, dc.low, crossfader_gain(deck, xfader))
            for deck, dc in decks.items()
        }

    def update(
        self,
        decks: dict[int, DeckControls],
        xfader: int,
        now: float,
    ) -> Optional[int]:
        if not decks:
            return None

        scores = self.scores(decks, xfader)

        leader = max(scores, key=lambda d: scores[d])
        leader_score = scores[leader]
        runner_score = max(
            (s for d, s in scores.items() if d != leader),
            default=0.0,
        )

        qualifies = (
            leader_score >= self.floor
            and (leader_score - runner_score) >= self.margin
        )
        if not qualifies:
            self._clear_pending()
            return None

        if leader == self.live:
            self._clear_pending()
            return None

        if self._pending != leader or self._pending_since is None:
            self._pending = leader
            self._pending_since = now
            return None

        if now - self._pending_since >= self.debounce_s:
            self.live = leader
            self._clear_pending()
            return leader

        return None
