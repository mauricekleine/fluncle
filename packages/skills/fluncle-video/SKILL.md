---
name: fluncle-video
description: "Make, render, or compose a Fluncle social video: the per-track video pipeline, social:preview, temporary Remotion compositions, the output bundle under out/[log-id]/, the near-blank canvas (ShaderLayer + GLSL, the audio hooks, useJourney, FloatingType, CloseCard), stills, the moodboard, and visual tests. Use whenever the task touches a Fluncle vertical clip on any surface, even small ones: authoring or registering a temporary track composition, writing a scene shader, picking a texture family or travelling vehicle, choosing a musical cut, running social:preview or remotion still, opening Remotion Studio, retinting a moodboard reference, critiquing a render, or packaging/uploading the video bundle. Also use when the user mentions the One Driver rule (One Vehicle Rule), the Always-Visible Vehicle, the Eclipse, the Retint Rule, the close card, NostalgicCosmos, the video kit, the video agent, or the presence doctrine (the layer-split law, the three-clocks law, the legibility ladder, the stranger test)."
---

# Fluncle Video

Use this skill to make Fluncle's per-track social videos: 1080×1920 vertical clips that put one banger under the burning eclipse, every one unmistakably Fluncle, no two looking alike. This skill is the constitution. The package (`packages/video`) is a near-blank canvas (pure machinery plus the fixed info layer, no imposed look), and the agent writes the scene and shader for each track itself.

This file is the router. Read it top-down, then load the reference for the phase you are in. Where a living doc in the repo adds detail, follow it, while the rulings here and in `references/` win on conflict.

## The two things that are always true

1. **The video IS the output bundle.** Author each video as one self-contained composition at `src/remotion/workbench/<CompId>.tsx` (`export default` the component, import only the core from `../cosmos`). `workbench/` is gitignored and `root.tsx` auto-registers everything in it (the composition id is the filename; use a kebab-case filename like `caustic-weave.tsx`, since `oxlint`'s `unicorn/filename-case` gate rejects PascalCase). Never edit `root.tsx`; a render touches no tracked file. After render, `ship` copies that exact source to `packages/video/out/<log-id>/composition.tsx` with `props.json`, `render.json`, and the footage; the R2 bundle is the durable archive.
2. **You write the scene.** There are no prebuilt vehicles, styled scene components, or static image assets (fonts excepted). Compose the scene and author the GLSL shader yourself against the core surface.

## Source priority

Read top-down; later sources fill in detail, earlier sources override on conflict.

1. The user's current brief and the `trackId` they gave you.
2. **This skill and its references** (`packages/skills/fluncle-video/`): the constitution (doctrine, failure modes, core surface, commands, workflow, cookbook).
3. `packages/video/README.md`: code-of-record for exact import names, props contract, `ShaderLayer` header, `GLSL.*` inventory, and composition registration. If a symbol name disagrees with the README, the README wins.
4. `packages/video/moodboard/MOODBOARD.md`: the references, seven texture families, and Retint Rule. Only first-party `posted/` collages may be sampled directly; everything else is technique reference.
5. `DESIGN.md` and `VOICE.md` at the repo root: the visual canon (Nostalgic Cosmos, palette doctrine, named rules) and the copy canon (every word on screen passes it).

## Core doctrine at a glance

Each clip is a **log entry** recovered from deep space, not a music visualizer or motion-graphics loop. The north star is fluid, organic, alive, and slightly alien. Treat the 1080×1920 frame as one integrated image (fully abstract or recognizably real, shown abstractly; representational is required for the automated feed). Obey the layer-split law (surface absorbs treatment; silhouette, depth cues, and monotonic luma ordering survive), the soul law (treatment remains visible at phone thumbnail size, with zero smooth analytic gradients), and the legibility ladder (distant rung 2–3 presence behind a rung-4 anchor). Read [references/doctrine.md](references/doctrine.md) for the full laws, tests, and exceptions behind the 11 rulings:

1. **One driver, one climax:** one travelling, beat-synced driver inside a whole-frame composition; climax is the driver's own material intensifying in the scene's palette; never bolt on a golden sun.
2. **Always-present composition:** establish presence from frame one and disclose across the arc; use an environment, never a dead backdrop (sticker test).
3. **Vehicle, grain, register, and structure diversity:** anchor on the immediate feed neighbour's poster (`palette`, `form`, `contrast`); rotate grain family and mechanically checked shader structural family (`cellular`, `flow`, `caustic`, `filament`, `lattice`, `radial`, `metaball`, `other`, gated by `judge:diversity`).
4. **Type is fixed; the art is variable:** render all facts through `TypePlate` and end with `CloseCard`; customize inks from the scene's palette, never layout.
5. **Metadata must visibly matter:** on-screen facts come only from Spotify metadata in props; spectral features and `contextNote`/`texture` shape direction without printing as text.
6. **The quad law:** full-bleed backgrounds fill every corner (no porthole vignette); localized layers fade color and alpha to 0.0 before quad edges.
7. **Motion law:** global translation uses an audio-free constant clock; all audio reactivity lives in internal deformation (gated by `judge:metrics` beat-pull; three-clocks law for presence scenes).
8. **Musical cut:** choose a 10–30s `--duration-ms` cut from the waveform that resolves on a drop or pre-transition (20s is fallback only) and record the reason.
9. **The music leads, the video follows:** pass the muted-audio test on the rendered MP4 by sharpening in-place material binds across structural, light, and texture channels while keeping motion smooth.
10. **The music dictates the shape:** evolve continuously with the track's energy curve and drop (gated by `judge:metrics` arc/deadness).
11. **Compose to the vehicle's nature:** hold symmetry when symmetric and commit to dead-centre or decisive off-centre mass when focal; exempt continuous translational fields.

## Live reference and automated conductor

Before choosing a vehicle, read the live diversity ledger (`bun run --cwd apps/cli fluncle admin tracks vehicles --json` on a dev Mac; the installed `fluncle` binary on the render box) and fetch/view the immediate found-date predecessor poster plus the last ~3 (`curl -s "https://found.fluncle.com/<log-id>/poster.jpg" -o /tmp/ref-<log-id>.jpg`). Judge the rendered pixels, not just the vehicle words.

When the hourly render conductor fires (`automation/render-queue.prompt.md` is the authoritative automated contract), `docs/agents/hermes/scripts/assign-video-axes.ts` injects binding environment variables:

- `FLUNCLE_VIDEO_GRAIN`: assigned grain family (`references/cookbook.md` §grain families).
- `FLUNCLE_VIDEO_REGISTER`: assigned register, always `representational`.
- `FLUNCLE_VIDEO_PALETTE_AVOID`: worn hue or texture direction to avoid.
- `FLUNCLE_RENDER_LOG_ID`: assigned finding (film this exact Log ID, never re-pick the queue head).

When set, these variables are **assignments**, not suggestions: ship with the assigned `--grain` and `--register` and steer clear of the avoid directive. When unset (manual/local render), free vehicle/grain selection and the immediate-neighbour rule apply.

## The constants you cannot touch

Bake boiling grain and Light-Years degradation into every shader (no core Grain overlay exists; amount and form fit the piece, low on clean electric finds, never zero at thumbnail scale, and never slow-boil to game gates). Deliver one committed climax from the vehicle's own material in the scene's palette (gold optional, never a bolted-on sun). Use Oxanium for brand marks and numerals only, `` `Artist — Title` `` with the one sanctioned em dash, `Found Jun 4` UTC tabular dates, warm darks only, and the `CloseCard` ending. Keep renders strictly deterministic using Remotion seeded `random()` and frame-derived values (never `Math.random`, `Date.now`, or `new Date()`). Follow the Retint Rule: gold is optional scene material, and type ink follows the scene's ending palette including `CloseCard`.

## Hard rails

- **Never publish to social.** Rendering is local unless the operator explicitly asks you to upload the R2 bundle. This skill never posts; social publishing runs separately through `fluncle-publish` (operator-triggered pushes or the gated 30-minute auto-advance).
- **Audio: the pipeline resolver only (Deezer/iTunes).** Never source audio from YouTube or rip full tracks. No legal audio means no video; stop and report.
- **One video per run. Never commit or push.** The workbench composition is gitignored scratch; leave it.
- **Every fact on screen comes from the props' Spotify metadata; every word passes `VOICE.md`.** Release year and label are authoritative and need no citation. Render only fields the props expose; never invent a fact or web-search for one.

## References

- [references/doctrine.md](references/doctrine.md): full aesthetic constitution, presence laws (layer-split, soul, legibility ladder, 5 moodboard proofs), and the 11 numbered doctrine rulings with tests and exceptions. Load when shaping concepts or resolving doctrine edge cases.
- [references/failure-modes.md](references/failure-modes.md): the 20 recurring failure modes and causal checks (worked pair `047.6.6P` vs `061.5.0W`, uncanny middle, presence killers, uniform wallpaper, plate-lane pitfalls, motion-gate traps). Load before critiquing stills and renders.
- [references/surface-and-commands.md](references/surface-and-commands.md): allowed imports from `src/remotion/cosmos.ts` (`ShaderLayer`, `GLSL.*`, audio hooks, `TrackAudio`, `useJourney`, `TypePlate`, `FloatingType`, `CloseCard`, `paletteMix`, R3F escape hatch) and every `packages/video` CLI command and gate. Load while coding or running gates.
- [references/workflow.md](references/workflow.md): the per-track runbook, end to end (`trackId` to props, metadata, concept, authoring, still-critique, gates, render + metrics gate, taste pass, ship, report). Load when starting a video.
- [references/cookbook.md](references/cookbook.md): shader and staging techniques (fbm haze, ridge/contour, dither/halftone, SDF and raymarched bodies, presence staging, plate lane, organic fields, stipple fields, frequency-band mapping, bloom, beat mapping, `GLSL.*` inventory, palette discipline). Load while authoring the shader.
