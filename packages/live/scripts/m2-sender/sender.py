# /// script
# requires-python = ">=3.10"
# dependencies = ["mido>=1.3", "python-rtmidi>=1.5"]
# ///

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
from typing import Optional

from livedeck import (
    CROSSFADER_CENTRE,
    DEFAULT_PREREAD_MAX_AGE_S,
    DeckControls,
    LiveDeckSelector,
    select_cached_identity,
)

CC_TRIM = 4
CC_HIGH = 7
CC_MID = 11
CC_LOW = 15
CC_FADER = 19

DECK_CHANNELS = {0: 1, 1: 2}

CROSSFADER_CHANNEL = 6
CROSSFADER_CC = 31

DEFAULT_PORT_SUBSTR = "DDJ-FLX4"

DEFAULT_VJ_PORT = 9000


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr, flush=True)


def resolve_target() -> tuple[str, int]:
    host = os.environ.get("FLUNCLE_VJ_HOST", "").strip()
    if not host:
        eprint(
            "FATAL: FLUNCLE_VJ_HOST is not set. The sender never hardcodes the "
            "VJ address — export FLUNCLE_VJ_HOST (and optionally FLUNCLE_VJ_PORT, "
            f"default {DEFAULT_VJ_PORT}) and re-run."
        )
        sys.exit(1)

    raw_port = os.environ.get("FLUNCLE_VJ_PORT", "").strip()
    if not raw_port:
        return host, DEFAULT_VJ_PORT
    try:
        port = int(raw_port)
    except ValueError:
        eprint(f"FATAL: FLUNCLE_VJ_PORT is not an integer: {raw_port!r}")
        sys.exit(1)
    if not (0 < port < 65536):
        eprint(f"FATAL: FLUNCLE_VJ_PORT out of range: {port}")
        sys.exit(1)
    return host, port


def fetch_identity(identity_cmd: Optional[str], deck: int) -> Optional[object]:
    if not identity_cmd:
        return None
    cmd = identity_cmd.replace("{deck}", str(deck))
    try:
        proc = subprocess.run(
            cmd,
            shell=True,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except subprocess.TimeoutExpired:
        eprint("warn: --identity-cmd timed out; sending transition without identity")
        return None
    if proc.returncode != 0:
        eprint(
            f"warn: --identity-cmd exited {proc.returncode}; "
            f"sending transition without identity: {proc.stderr.strip()[:200]}"
        )
        return None
    out = proc.stdout.strip()
    if not out:
        return None
    try:
        return json.loads(out)
    except json.JSONDecodeError as exc:
        eprint(f"warn: --identity-cmd stdout was not JSON ({exc}); dropping identity")
        return None


def send_transition(
    sock: socket.socket,
    host: str,
    port: int,
    deck: int,
    identity: Optional[object],
) -> None:
    packet: dict[str, object] = {"type": "transition", "deck": deck}
    if identity is not None:
        packet["identity"] = identity
    payload = json.dumps(packet).encode("utf-8")
    sock.sendto(payload, (host, port))
    tag = "with identity" if identity is not None else "no identity"
    eprint(f"transition -> deck {deck}  ({host}:{port})  [{tag}]")


def open_input(port_substr: str):
    import mido  # noqa: PLC0415 — lazy so the module imports without a backend

    names = mido.get_input_names()
    match = next((n for n in names if port_substr in n), None)
    if match is None:
        eprint(
            f"FATAL: no MIDI input matching {port_substr!r}. Available inputs: "
            f"{names or '(none)'}. Is the controller connected and the DJ "
            "software running?"
        )
        sys.exit(1)
    eprint(f"listening on MIDI input: {match}")
    return mido.open_input(match)


def run(port_substr: str, identity_cmd: Optional[str]) -> None:
    host, port = resolve_target()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    selector = LiveDeckSelector()
    decks = {1: DeckControls(), 2: DeckControls()}
    xfader = CROSSFADER_CENTRE

    identity_cache: dict[int, tuple[object, float]] = {}
    preread_for: Optional[int] = None

    inport = open_input(port_substr)
    eprint(f"sending transitions to {host}:{port}")

    for msg in inport:
        if msg.type != "control_change":
            continue

        channel, control, value = msg.channel, msg.control, msg.value

        if channel == CROSSFADER_CHANNEL and control == CROSSFADER_CC:
            xfader = value
        elif channel in DECK_CHANNELS:
            deck = decks[DECK_CHANNELS[channel]]
            if control == CC_FADER:
                deck.fader = value
            elif control == CC_LOW:
                deck.low = value
            elif control == CC_MID:
                deck.mid = value
            elif control == CC_HIGH:
                deck.high = value
            elif control == CC_TRIM:
                deck.trim = value
            else:
                continue
        else:
            continue

        committed = selector.update(decks, xfader, now=time.monotonic())

        pending = selector.pending
        if pending is not None and pending != preread_for:
            identity = fetch_identity(identity_cmd, pending)
            if identity is not None:
                identity_cache[pending] = (identity, time.monotonic())
            preread_for = pending
        elif pending is None:
            preread_for = None

        if committed is not None:
            identity = select_cached_identity(
                identity_cache, committed, time.monotonic(), DEFAULT_PREREAD_MAX_AGE_S
            )
            if identity is None:
                identity = fetch_identity(identity_cmd, committed)
            send_transition(sock, host, port, committed, identity)
            identity_cache.pop(committed, None)
            preread_for = None


def main() -> None:
    parser = argparse.ArgumentParser(
        description=(
            "Read the DJ mixer's MIDI, detect the live deck, and emit a UDP "
            "transition to the live bridge. VJ host/port come from "
            "FLUNCLE_VJ_HOST / FLUNCLE_VJ_PORT."
        )
    )
    parser.add_argument(
        "--port-substr",
        default=DEFAULT_PORT_SUBSTR,
        help=f"substring identifying the controller MIDI port (default: {DEFAULT_PORT_SUBSTR})",
    )
    parser.add_argument(
        "--identity-cmd",
        default=None,
        help=(
            "optional shell command whose JSON stdout is attached to each "
            "transition packet under 'identity'. A {deck} placeholder is replaced "
            "with the live deck number, e.g. 'deckwatch.py --once --deck {deck}'. "
            "Read for the debounce candidate BEFORE the flip and cached, so the read "
            "is off the critical path. Fully decoupled — the sender imports no deck/OCR module."
        ),
    )
    args = parser.parse_args()

    try:
        run(args.port_substr, args.identity_cmd)
    except KeyboardInterrupt:
        eprint("\nstopped.")


if __name__ == "__main__":
    main()
