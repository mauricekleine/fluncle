import base64
import io
import json
import os
import sys
import urllib.error
import urllib.request

from PIL import Image

MODEL = "gemini-3.1-flash-image"
URL = f"https://generativelanguage.googleapis.com/v1/models/{MODEL}:generateContent"
ASSETS = "packages/sprites/assets"


def hexes(*hs):
    return [tuple(int(h[i : i + 2], 16) for i in (1, 3, 5)) for h in hs]


CREAMS = hexes("#fffbf2", "#f4ead7", "#b7ab95", "#6e6657")
BLACKS = hexes("#090a0b", "#10100d", "#171611")
GOLDS = hexes("#ffd057", "#f5b800", "#b88a00", "#7a5c00")
GOLD1 = hexes("#f5b800")
REDS = hexes("#ffa18f", "#ff6b57", "#b23c2e", "#7a2418")
COOL = hexes("#46527a")
TEAL = hexes("#3a5f5c")

TAIL = (
    ", detailed 16-bit pixel-art game icon, a uniform THREE-QUARTER VIEW where EVERY object "
    "faces the SAME way — angled so its front faces toward the LOWER-LEFT of the frame and the "
    "form recedes toward the UPPER-RIGHT (a consistent top-right-to-bottom-left orientation, "
    "like one tidy sprite sheet), seen from slightly above — a single centered object, no "
    "scene, no ground, cel-shaded volume in a few clear value steps with strong dark edges, "
    "one soft light from the UPPER-LEFT, on a solid flat pure magenta #FF00FF background. Sharp "
    "clean pixels, no blurry anti-aliasing, no gradient banding, no dither, no drop shadow, no "
    "text, no logos, no UI."
)

TAIL_FRONT = (
    ", detailed 16-bit pixel-art game icon, a FRONT VIEW with the object standing vertically "
    "and pointing straight UP, seen head-on and symmetric with its nose at the top facing the "
    "viewer, centered, NOT tilted and NOT rotated to three-quarter — a single object, no scene, "
    "no ground, cel-shaded volume in a few clear value steps with strong dark edges, one soft "
    "light from the UPPER-LEFT, on a solid flat pure magenta #FF00FF background. Sharp clean "
    "pixels, no blurry anti-aliasing, no gradient banding, no dither, no drop shadow, no text, "
    "no logos, no UI."
)
TAIL_REAR = (
    ", detailed 16-bit pixel-art game icon, a REAR VIEW seen from directly behind with the craft "
    "pointing straight UP and AWAY from the viewer, vertical and symmetric — you see its back, "
    "with the engine exhausts nearest the viewer at the bottom and the nose pointing away at the "
    "top, centered, NOT tilted and NOT rotated to three-quarter — a single object, no scene, no "
    "ground, cel-shaded volume in a few clear value steps with strong dark edges, one soft light "
    "from the UPPER-LEFT, on a solid flat pure magenta #FF00FF background. Sharp clean pixels, "
    "no blurry anti-aliasing, no gradient banding, no dither, no drop shadow, no text, no logos, "
    "no UI."
)

TAIL_FACE = (
    ", detailed 16-bit pixel-art game icon, a FACE-ON VIEW seen straight down the axis — a "
    "perfectly ROUND, radially symmetric disc filling the frame as a true circle, NOT tilted into "
    "an ellipse and NOT rotated to three-quarter — a single centered object, no scene, no ground, "
    "no stars, cel-shaded volume in a few clear value steps with strong dark edges, one soft light "
    "from the UPPER-LEFT, on a solid flat pure magenta #FF00FF background. Sharp clean pixels, no "
    "blurry anti-aliasing, no gradient banding, no dither, no drop shadow, no text, no logos, no "
    "UI."
)

ADD_OUTLINE = True
OUTLINE_RGB = (9, 10, 11)


def p(subject):
    return "pixel art game sprite of " + subject + TAIL


def pf(subject):
    return "pixel art game sprite of " + subject + TAIL_FRONT


def pr(subject):
    return "pixel art game sprite of " + subject + TAIL_REAR


def pc(subject):
    return "pixel art game sprite of " + subject + TAIL_FACE


SPRITES = {
    "asteroid": {
        "collection": "galaxy",
        "w": 44,
        "palette": CREAMS + BLACKS,
        "prompt": p(
            "a chunky space asteroid, a lumpy cream and warm-grey boulder with several dark "
            "round craters, only cream and warm greys"
        ),
    },
    "earth": {
        "collection": "galaxy",
        "w": 42,
        "palette": COOL + TEAL + CREAMS + BLACKS,
        "prompt": p(
            "the planet Earth as a round globe, deep cool-blue oceans with cream-and-teal "
            "continents and a soft cream highlight on the upper-left, blue and teal only on the "
            "planet"
        ),
    },
    "roadster": {
        "collection": "galaxy",
        "w": 46,
        "palette": REDS + CREAMS + BLACKS,
        "prompt": p(
            "a sleek red convertible sports car seen from the side, a glossy red body with "
            "cream and warm-grey wheels and windshield and a small cream interior, the car body "
            "is red"
        ),
    },
    "ship": {
        "collection": "galaxy",
        "w": 42,
        "palette": CREAMS + BLACKS + GOLD1 + REDS,
        "prompt": pr(
            "a sleek small spaceship fighter, a cream and warm-grey hull with swept-back wings "
            "and gold wing edges and a dark cockpit, twin engine thrusters glowing warm at the "
            "tail, gold only on the wing edges, red only on the engine glow"
        ),
    },
    "ufo": {
        "collection": "galaxy",
        "w": 46,
        "palette": CREAMS + BLACKS + TEAL,
        "prompt": p(
            "a classic flying saucer UFO, a cream and warm-grey metallic disc with a domed glass "
            "top and a row of small dark-teal lights underneath, teal only on the lights"
        ),
    },
    "event-horizon": {
        "collection": "void",
        "w": 48,
        "palette": BLACKS + CREAMS + GOLD1,
        "prompt": pc(
            "a black hole seen head-on: a perfectly round, pitch-black void disc with absolutely "
            "nothing inside it, hugged by a thin bright rim of light bent around its edge — the "
            "rim is crisp cream-white, brightest as one hot gold arc on the upper-left where the "
            "light piles up, fading to warm grey at the lower-right; the whole inside of the "
            "circle is flat empty black, gold only on that single upper-left arc of the rim"
        ),
    },
    "accretion": {
        "collection": "void",
        "w": 72,
        "palette": CREAMS + BLACKS + GOLD1 + REDS,
        "prompt": pc(
            "the accretion ring of a black hole and nothing else: a flat circular RING of glowing "
            "dust seen face-on, with a big wide EMPTY HOLE punched through the middle so the flat "
            "magenta background shows straight through the centre of the ring — the ring itself is "
            "clumpy streaks of cream and warm-grey dust swirling around, with a hot gold inner "
            "edge and a few small red-hot flecks caught in it, gold only on the inner edge, red "
            "only on a few flecks, and the centre of the ring is pure empty magenta background"
        ),
    },
    "discman": {
        "collection": "void",
        "w": 42,
        "palette": CREAMS + BLACKS + GOLD1,
        "prompt": p(
            "a portable CD player (a discman) tumbling loose through space, a cream and warm-grey "
            "rounded-square case with a raised circular lid and a small dark window on the front, "
            "one small round gold play button on the lid, gold only on the play button; a single "
            "thin dark headphone cable coils out from one corner in a clean curved loop like a "
            "drawn line, no blobby mass, no gold and no red on the cable"
        ),
    },
    "probe": {
        "collection": "probes",
        "w": 126,
        "palette": CREAMS + BLACKS + GOLDS,
        "prompt": p(
            "an unmanned deep-space survey probe in the Voyager style, a large round cream "
            "high-gain dish antenna facing lower-left with a thin dark feed spike, behind it a "
            "compact warm-grey instrument bus body with small gold instrument panels, gold only "
            "on the panels, one long thin boom arm trailing to the upper-right with a small "
            "sensor at its end"
        ),
    },
    "telescope": {
        "collection": "probes",
        "w": 118,
        "palette": CREAMS + BLACKS + GOLDS,
        "prompt": p(
            "a reflector telescope on a sturdy warm-grey fork mount and tripod, a long cream "
            "main tube pointing to the lower-left with a dark open aperture, one small gold "
            "focus knob near the eyepiece, gold only on the knob, clean mechanical joints"
        ),
    },
}


def generate(prompt: str) -> bytes:
    body = json.dumps({"contents": [{"parts": [{"text": prompt}]}]}).encode()
    req = urllib.request.Request(
        URL,
        data=body,
        headers={"Content-Type": "application/json", "x-goog-api-key": os.environ["GEMINI_API_KEY"]},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = json.load(resp)
    except urllib.error.HTTPError as err:
        print("Gemini API error:", err.read().decode()[:600], file=sys.stderr)
        raise
    for cand in data.get("candidates", []):
        for part in cand.get("content", {}).get("parts", []):
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                return base64.b64decode(inline["data"])
    raise RuntimeError("no image in response: " + json.dumps(data)[:400])


def is_bg(px) -> bool:
    r, g, b = px[0], px[1], px[2]
    return r > 150 and b > 120 and g < 110


def nearest(px, palette):
    r, g, b = px
    return min(palette, key=lambda c: (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2)


def add_outline(img: Image.Image) -> Image.Image:
    pad = Image.new("RGBA", (img.width + 2, img.height + 2), (0, 0, 0, 0))
    pad.paste(img, (1, 1))
    src = pad.load()
    W, H = pad.size
    solid = [[src[x, y][3] >= 128 for y in range(H)] for x in range(W)]
    out = pad.copy()
    op = out.load()
    for y in range(H):
        for x in range(W):
            if solid[x][y]:
                continue
            if any(
                0 <= x + dx < W and 0 <= y + dy < H and solid[x + dx][y + dy]
                for dx in (-1, 0, 1)
                for dy in (-1, 0, 1)
            ):
                op[x, y] = (*OUTLINE_RGB, 255)
    return out


def process(raw: bytes, w: int, palette) -> Image.Image:
    img = Image.open(io.BytesIO(raw)).convert("RGBA")
    px = img.load()
    W, H = img.size
    minx, miny, maxx, maxy = W, H, 0, 0
    for y in range(H):
        for x in range(W):
            if is_bg(px[x, y]):
                px[x, y] = (0, 0, 0, 0)
            else:
                minx, miny, maxx, maxy = min(minx, x), min(miny, y), max(maxx, x), max(maxy, y)
    if maxx <= minx:
        raise RuntimeError("keyed image is empty — was the background magenta?")
    img = img.crop((minx, miny, maxx + 1, maxy + 1))
    img = img.resize((w, max(1, round(img.height * (w / img.width)))), Image.LANCZOS)
    out = Image.new("RGBA", img.size, (0, 0, 0, 0))
    sp, op = img.load(), out.load()
    for y in range(img.height):
        for x in range(img.width):
            r, g, b, a = sp[x, y]
            if a < 110:
                continue
            op[x, y] = (*nearest((r, g, b), palette), 255)
    return add_outline(out) if ADD_OUTLINE else out


def main(names):
    for name in names:
        spec = SPRITES.get(name)
        if not spec:
            print(f"!! no SPRITES entry for '{name}' — add {{w, palette subset, prompt}}")
            continue
        out_dir = f"{ASSETS}/{spec.get('collection', 'galaxy')}"
        os.makedirs(out_dir, exist_ok=True)
        print(f".. {name}: generating", flush=True)
        img = process(generate(spec["prompt"]), spec["w"], spec["palette"])
        img.save(f"{out_dir}/{name}.png")
        print(f"   -> {out_dir}/{name}.png {img.size}  (PILOT it: gate + view it next to the family)")


if __name__ == "__main__":
    main(sys.argv[1:] or list(SPRITES))
