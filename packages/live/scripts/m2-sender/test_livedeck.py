# /// script
# requires-python = ">=3.10"
# dependencies = ["pytest>=8"]
# ///

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "livedeck", Path(__file__).with_name("livedeck.py")
)
assert _spec and _spec.loader
ld = importlib.util.module_from_spec(_spec)
sys.modules["livedeck"] = ld
_spec.loader.exec_module(ld)

DeckControls = ld.DeckControls
LiveDeckSelector = ld.LiveDeckSelector
CROSSFADER_CENTRE = ld.CROSSFADER_CENTRE
select_cached_identity = ld.select_cached_identity


def decks(
    d1_fader: int = 0,
    d1_low: int = 64,
    d2_fader: int = 0,
    d2_low: int = 64,
) -> dict[int, "ld.DeckControls"]:
    return {
        1: DeckControls(fader=d1_fader, low=d1_low),
        2: DeckControls(fader=d2_fader, low=d2_low),
    }


def drive(selector, snapshot, xfader, start, *, steps=20, dt=0.05):
    committed = []
    t = start
    for _ in range(steps):
        got = selector.update(snapshot, xfader, now=t)
        if got is not None:
            committed.append(got)
        t += dt
    return committed



def test_audible_full_fader_full_bass_full_crossfader_is_one():
    assert ld.audible(127, 127, 1.0) == pytest.approx(1.0, abs=1e-6)


def test_audible_bass_kill_zeroes_the_deck():
    assert ld.audible(127, 0, 1.0) == 0.0


def test_audible_fader_down_zeroes_the_deck():
    assert ld.audible(0, 127, 1.0) == 0.0


def test_crossfader_gain_endpoints():
    assert ld.crossfader_gain(1, 0) == pytest.approx(1.0)
    assert ld.crossfader_gain(2, 0) == pytest.approx(0.0)
    assert ld.crossfader_gain(1, 127) == pytest.approx(0.0)
    assert ld.crossfader_gain(2, 127) == pytest.approx(1.0)
    assert ld.crossfader_gain(1, CROSSFADER_CENTRE) == pytest.approx(0.5, abs=0.01)
    assert ld.crossfader_gain(2, CROSSFADER_CENTRE) == pytest.approx(0.5, abs=0.01)



def test_clean_A_to_B_flips_live_deck_exactly_once():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    got = drive(sel, decks(d1_fader=127, d1_low=127), xf, start=0.0)
    assert got == [1]
    assert sel.live == 1

    got = drive(sel, decks(d1_fader=0, d2_fader=127, d2_low=127), xf, start=1.0)
    assert got == [2]
    assert sel.live == 2


def test_fader_wiggle_below_margin_does_not_flip():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    drive(sel, decks(d1_fader=127, d1_low=127), xf, start=0.0)
    assert sel.live == 1

    got = drive(sel, decks(d1_fader=127, d1_low=127, d2_fader=30), xf, start=1.0)
    assert got == []
    assert sel.live == 1


def test_both_decks_full_holds_the_incumbent():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    drive(sel, decks(d1_fader=127, d1_low=127), xf, start=0.0)
    assert sel.live == 1

    got = drive(
        sel,
        decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127),
        xf,
        start=1.0,
    )
    assert got == []
    assert sel.live == 1


def test_debounce_suppresses_a_flip_flop():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    drive(sel, decks(d1_fader=127, d1_low=127), xf, start=0.0)
    assert sel.live == 1

    assert sel.update(decks(d1_fader=127, d1_low=0, d2_fader=127, d2_low=127), xf, now=1.00) is None
    assert sel.update(decks(d1_fader=127, d1_low=0, d2_fader=127, d2_low=127), xf, now=1.10) is None
    assert sel.update(decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127), xf, now=1.20) is None
    assert sel.update(decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127), xf, now=1.60) is None

    assert sel.live == 1


def test_low_eq_kill_on_incumbent_flips_even_at_full_fader():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    drive(sel, decks(d1_fader=127, d1_low=127), xf, start=0.0)
    both_full = decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127)
    drive(sel, both_full, xf, start=1.0)
    assert sel.live == 1

    killed = decks(d1_fader=127, d1_low=0, d2_fader=127, d2_low=127)
    got = drive(sel, killed, xf, start=2.0)
    assert got == [2]
    assert sel.live == 2



def test_below_floor_never_acquires_a_deck():
    sel = LiveDeckSelector()
    got = drive(sel, decks(d1_fader=10, d1_low=64), CROSSFADER_CENTRE, start=0.0)
    assert got == []
    assert sel.live is None


def test_debounce_requires_time_not_just_repetition():
    sel = LiveDeckSelector()
    snap = decks(d1_fader=127, d1_low=127)
    xf = CROSSFADER_CENTRE
    for _ in range(10):
        assert sel.update(snap, xf, now=0.0) is None
    assert sel.live is None
    assert sel.update(snap, xf, now=0.3) == 1
    assert sel.live == 1


def test_crossfader_slam_swaps_the_live_deck():
    sel = LiveDeckSelector()
    both = decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127)

    got = drive(sel, both, 0, start=0.0)
    assert got == [1]

    got = drive(sel, both, 127, start=1.0)
    assert got == [2]



def test_pending_exposes_the_debounce_candidate_before_commit():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE

    assert sel.update(decks(d1_fader=127, d1_low=127), xf, now=0.0) is None
    assert sel.pending == 1
    assert sel.update(decks(d1_fader=127, d1_low=127), xf, now=0.3) == 1
    assert sel.pending is None

    swap = decks(d1_fader=0, d2_fader=127, d2_low=127)
    assert sel.update(swap, xf, now=1.0) is None
    assert sel.pending == 2
    assert sel.update(swap, xf, now=1.4) == 2
    assert sel.pending is None


def test_pending_clears_when_a_flipflop_challenger_vanishes():
    sel = LiveDeckSelector()
    xf = CROSSFADER_CENTRE
    sel.update(decks(d1_fader=127, d1_low=127), xf, now=0.0)
    sel.update(decks(d1_fader=127, d1_low=127), xf, now=0.3)
    sel.update(decks(d1_fader=127, d1_low=0, d2_fader=127, d2_low=127), xf, now=1.0)
    assert sel.pending == 2
    sel.update(decks(d1_fader=127, d1_low=127, d2_fader=127, d2_low=127), xf, now=1.1)
    assert sel.pending is None
    assert sel.live == 1



def test_cached_identity_fresh_hit_is_returned():
    ident = {"deck": 2, "title": "Strength", "artist": "Technimatic"}
    cache = {2: (ident, 100.0)}
    assert select_cached_identity(cache, 2, now=101.0, max_age_s=5.0) is ident


def test_cached_identity_miss_returns_none():
    assert select_cached_identity({}, 1, now=0.0, max_age_s=5.0) is None
    assert select_cached_identity({2: ({}, 0.0)}, 1, now=0.0, max_age_s=5.0) is None


def test_cached_identity_stale_read_falls_back_to_none():
    cache = {1: ({"title": "old"}, 100.0)}
    assert select_cached_identity(cache, 1, now=106.0, max_age_s=5.0) is None
    assert select_cached_identity(cache, 1, now=105.0, max_age_s=5.0) is not None


def test_cached_identity_default_max_age_is_used():
    ident = {"title": "t"}
    cache = {1: (ident, 0.0)}
    assert select_cached_identity(cache, 1, now=ld.DEFAULT_PREREAD_MAX_AGE_S) is ident
    assert select_cached_identity(cache, 1, now=ld.DEFAULT_PREREAD_MAX_AGE_S + 0.1) is None
