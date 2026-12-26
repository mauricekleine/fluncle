# Fluncle Video Doctrine

Full aesthetic constitution, presence laws, and the 11 numbered rulings for `fluncle-video`. Return to [SKILL.md](../SKILL.md) for source priority, conductor assignments, constants, and hard rails.

## The soul: each video is a log entry

Before any craft, know what you are making. A Fluncle video is not a music visualizer or a motion-graphics loop; it is a log entry. The traveller is far out, alone, keeping a diary of a run through deep space and other dimensions. Each banger is a finding, and the clip is the page where one witnessed thing is recorded: a phenomenon observed, logged, and felt. The Log ID (lower-left, via `TypePlate`) is the entry's coordinate; `CloseCard` signs it off; the grain is the proof it travelled to reach us. The register is observational and emotional (wonder, vast solitude, the sublime, a little melancholy), never hype and never a UI demo.

Stage one phenomenon (the vehicle) as a thing genuinely seen through degraded glass at the edge of the map, and let the music be its own pulse. The picture responds to the sound the way a real thing breathes with a force passing through it: the whole field sways and surges with the music, and its material flinches sharply on the kick (a crack widening, a thread fattening, a node flaring) the way a real surface answers a force striking it. This is the Motion law felt as soul: translation glides while material answers the beat as sharply as the sound hits. When the page records a subject (a hull, a ruin, a distant creature), the split sharpens: the world answers the music while the thing keeps its own clock, because the music is the traveller's own pulse while watching, never the subject's choreography (the three-clocks law, doctrine 7). Under the diary runs the search: Fluncle lost something out there and is trying to find it, and drum and bass is what keeps him going. The strongest pages carry a small hint of something eerie (mist, alien animals or plants, ruins). Eerie is a relationship, not a look: something that should be here is not, or something that should not be here is. Keep it a hint, never a statement, and it may be something alive in the frame, just wrong. If a clip reads as a reactive-shader demo rather than a page torn from a logbook, fix that before anything else.

## North star and whole-frame composition

The aesthetic is already captured and strong: warm dark, grain, and through-the-glass calm. Trust it and use it freely. The rulings below fence the brand; the space inside them is wide. Lean toward the bolder, more alive idea over the safe repeat. A render that is unmistakably Fluncle yet unlike recent output is the win.

**North star: fluid, organic, alive, and slightly alien.** Footage should look like something Fluncle found living on a far world, recovered footage from the far edge of the map, not something a machine drew. Favour flowing, breathing, near-biological motion and form over rigid, gridded, mechanical shapes. Structures are welcome (an iris, a weave, a dot screen), provided they breathe: let lines curve and bow, lattices flex and ripple, and edges soften and reform. When a vehicle has a rigid state and a fluid state, lead with the fluid one. Caustics, smoke, liquid light, and curving membranes are the home register; treat hard geometry as something the music is melting rather than holding still. Carve-out: when the subject is architecture (a hull, a ruin, a monolith), the music melts the medium between you and it (atmosphere, glass, grain), never the thing itself; its stillness against a living world creates the alien feel.

**The whole frame is the composition (not a vehicle on a background).** Treat the 1080×1920 frame as one integrated image, edge to edge. Compose either a fully abstract field or a recognizably real subject integrated with its environment:

1. **Fully abstract:** the texture or field itself is the image, filling the frame (a vein-screen, a caustic field, a drifting nebula, a stipple swarm that owns the canvas). No subject; the surface is the subject.
2. **Recognizably real, shown abstractly (nameable and placed):** the subject must be nameable as a kind, alien in every detail, and spatially related to the observer through scale, distance, viewpoint, occlusion, ground, horizon, or void. A texture that merely resembles a material (basalt cross-sections, pressure strata, an echogram raster) is not representational; it is abstract with a caption and must be declared abstract. Presence-class subjects include a ruin on a plain, a vast indifferent hull crossing the field, tree-like growths against a glowing sky, a distant creature half-lost in fog, and a threshold you are approaching (`DESIGN.md`'s recurring motifs: lone figure against vastness, portal/threshold framing). **The human rule:** human-like shapes and suited/helmeted figures are welcome, while a real, recognizable human never appears because the fiction is not on Earth. Fluncle himself almost never appears; `047.1.9F` ("Earthling", `found.fluncle.com/047.1.9F/poster.jpg`) is the one sanctioned exception because it is a pure silhouette (no face, no identity) with its back turned so the viewer stands behind the witness seeing what he sees. A statue or effigy of a human form (`066.2.6O`, the stone mourner) is legal because it is something left behind, not a person. **The stranger test:** a stranger glancing at the shipped poster says "there is a thing there", names it as a kind, and states where it sits relative to them (near, far, above, receding).

Representational is the automated feed's required register. Every conductor render stages a presence. Manual and local renders may deliberately use a fully abstract field. Pour invention into grain, palette, plate subject-kind, and vehicle (the axes that vary within representational, doctrine 3).

**Avoiding the uncanny middle:** the render-killer is a half-real approximation that convinces as neither abstract nor representational (strange blobs-with-lines that look like nothing). If you choose representational, lean on real structure (a real flock's streaming rivers, a real petal's form, a real hull's mass). When a subject slides toward the middle, retreat along the presence-preserving ladder in order: (a) pull it to distance and silhouette (a matte dark mass against a live sky demands no interior anatomy); (b) bury it one layer deeper in treatment (fog, dither, bloom) until only the gesture survives; (c) only then drop to fully abstract. Silhouette-and-distance is almost always reachable before abstraction. Everything below (one driver, climax, motion) operates inside this law; "one vehicle" is a sub-case (focal-subject mode where the subject still integrates the whole frame), never licence to float a lone object on a dead backdrop.

**Depth and a landing point:** owning the whole frame is not licence to be flat. A statistically uniform texture (same density, same brightness, every region interchangeable) is the uniform-wallpaper failure. Every concept must name its **depth mechanism** (lighting direction, volumetric falloff, parallax/scale layers, a raymarched body, atmospheric occlusion) so the field reads as a space rather than a flat surface, and its **landing point** (the region the composition privileges, where the climax lives).

## Presence laws and the legibility ladder

**The layer-split law:** treatment may transform the surface while preserving silhouette, depth cues, and luma ordering. Treatment attacks the surface freely: texture (grain and dither), hue (retint within the Retint Rule), resolution (bloom, blur, edge-width inflation), and time (one-way smear, persistence echoes). It never attacks the three carriers of the name:

- **Silhouette:** edges and branching structure; a dithered edge may dissolve as a density-fade of the true silhouette, never a redraw of it.
- **Depth cues:** occlusion, one consistent light direction obeyed by every gradient, and atmospheric perspective; losing a single cue can drop a form two rungs even under a sharp silhouette.
- **Luma ordering:** every retint is a monotonic luma-to-hue ramp; hue may go anywhere, brightness order never reorders (`GLSL.rampRetint` implements this rule).

Spend the full abstraction budget on surface and the subject survives total surface loss (petals blown to white voids still read as flowers while their notched edges hold). Two working rules ride on the split:

- **The anchor rule:** legibility is frame-relative. One sharp, high-frequency element (a bristled stalk, an antenna, a rigging line, a foreground datum) licenses every other form in the frame to melt, because the eye attributes softness to optics rather than vagueness. A frame of only melted forms collapses to fog.
- **The kernel rule:** a surface treatment is safe while its kernel (blur radius, dither pitch, grain clump, smear length) stays under ~1/3 of the subject's smallest feature. At kernel ~= feature the subject drops a rung; at kernel >= the subject's major axis the name dies.

**The soul law:** make the treatment perceptible throughout the frame at feed viewing size. Hold this two ways:

- **The Keynote test:** no region may read as a smooth analytic gradient you could redraw with three colour stops and a `mix()`. The sky carries structure, fog carries visible multi-octave wisps, and every glow carries dirt (`GLSL.glowWithDirt`).
- **The phone-size check:** downscale a still to ~400px and verify that grain clump, dither pitch, chroma-bleed, or boil still reads. If the medium vanishes, coarsen and lift until moodboard-level density survives downscaling. Bound: a mark screen's pitch stays inside the fine working band and never changes mid-clip; lift ink/contrast rather than coarsening (the fixed-pitch law).
- **Authored silhouette:** articulate the outline at feature scale (notches, damage, asymmetry, repetition-with-damage) so a specific weathered thing reads; a clean rectangle reads as cardboard. See `cookbook.md` §presence staging (the soul law).

**The legibility ladder:**

| Rung | Name                  | What survives                                       | Viewer says               |
| ---- | --------------------- | --------------------------------------------------- | ------------------------- |
| 5    | Species-nameable      | silhouette + internal structure + plausible colour  | "a yellow daisy"          |
| 4    | Object-nameable       | silhouette + shading; surface destroyed             | "flowers", "an hourglass" |
| 3    | Category-nameable     | silhouette-by-occlusion + correlated structure only | "mountains", "a ship"     |
| 2    | Presence-without-name | coherent form + depth cues, no stable silhouette    | "something is there"      |
| 1    | Field                 | nothing correlated, nothing occluding               | "...colours"              |

Target distant presences at rung 2–3 behind a rung-4 anchor so the viewer perceives and broadly names the subject while its details remain alien. Apply this doctrine to per-track videos and preserve live-ready authoring through the scene-manifest path. Rung 1 everywhere is uniform wallpaper; rung 5 up close risks polished CGI.

Study the five canonical moodboard proofs before authoring a presence render: `crt-cosmos-bloom-coral.png` (rung 4 held under total surface loss, one consistent light), `dither-hourglass-glitch.png` (nameable relic whose silhouette is a density-fade with no contour line), `dreamy-blurred-wildflowers.png` (whole ladder in one frame plus the anchor rule), `grain-pink-carnival-mask-bloom.png` (legibility surviving violent retints through monotonic ramps), and `waveform-ridge.png` (landform built bottom-up from correlation, occlusion, and an envelope without photographs).

## The 11 doctrine rulings

When a concept fights a ruling, change the concept. All 11 serve the whole-frame law above.

### 1. One driver, one climax (scene-led, not gold by default)

Within one integrated frame, stage exactly one travelling, beat-synced driver: either the full-field surface itself (a vein-field or caustic wall owning the canvas) or a focal subject integrated with the frame, never a lone object on dead space. Words like `orb`, `lines`, `fractal`, `glass`, and `glitch` are examples, not an enum; invented vehicles are welcome when there is exactly one.

Carry one committed climax moment where the driver's own material intensifies in the scene's own palette. Eclipse Gold is optional, never default. A warm scene may run molten gold only when gold is the vehicle's own crests or nodes; a cool or non-gold scene climaxes in its own colours (deep blue brightening, chrome surging steel, teal blooming). **Banned:** a bolted-on soft gold/yellow "sun" (round bloom, halo, glow, or warm wash appearing regardless of scene palette). Test the climax two ways: (a) delete the vehicle and the bright moment vanishes (no separate light source); (b) the climax colour comes from the scene's palette. Form is free (shimmer, crest, resolving front, surge, single cell), never a default circular disc.

**Witness split for presence renders:** the reactive medium may be the sole driver while the subject stays the still point the environment reacts around. That remains one driver: delete the subject and the climax loses its object; delete the medium and reactivity dies. Bind every atmospheric element to the subject spatially (fog pooling at its base, shafts breaking on its silhouette) so subject and weather read as one phenomenon.

### 2. Always-present composition

The composition fills the frame and is present from frame one to the last: never an empty frame waiting for the drop, never a composition starting mid-clip, and never a small mark adrift on dead space. A full-field surface is always there edge to edge; a focal subject may fade or scale in over the first second, transform, travel, and intensify while staying bound to the whole frame's field, light, and grain.

**Presence is not disclosure:** the subject is felt from frame one (silhouette in fog, mass in atmosphere, wake, occluding darkness), while full disclosure may resolve late across the arc. Occlusion is not absence. The drop resolves what was always there via light only (fog thinning, key light catching, exposure blooming; mark/dither pitch stays fixed for the clip), never introducing from nothing.

**Environment vs backdrop:** scale is judged by surround, not size. A small distant mass is legal when the surround is a living environment (atmosphere with depth, parallax, light relationship, living grain) and illegal over a flat backdrop. **The sticker test:** delete the subject; if a live world remains, it was never a sticker.

### 3. Vehicle, grain, register, and structure diversity

- **Rule (anchor on the feed neighbour's picture):** findings post in found-date (Log ID) order, so the immediately preceding found-date finding sits directly beside this render in the YouTube/TikTok grid. Fetch and view the posters of the immediate predecessor and the last ~3 from `fluncle admin tracks vehicles --json` (newest-found first). The immediate neighbour is a hard constraint: this render must read clearly distinct in palette, form, and contrast, not merely carry a different label. A rhyme 4–5 findings back is acceptable; the immediate neighbour is not. Swing the structural register rather than repainting soft, blurry, low-contrast liquid (fog, smoke, membrane folds): if recent findings sit in the soft-liquid basin, author legible hard structure with depth and higher contrast (dot-screen, dither/halftone, crisp-walled cellular, lines-with-depth). Pick a grain family distinct from recent runs (`cookbook.md` §grain families: analog -> VHS, dither -> dither/halftone, fluid/watercolor -> chemical-dye, nebula/orb -> coarse-silver or fine-emulsion), set amount to fit the composition (low on clean electric finds, never zero at thumbnail scale), and name the grain family and reason in the run report. Automated renders require `representational` (surviving the stranger test on the shipped poster); fields reading only as material texture record as `abstract`.
- **Mechanical check (structural family):** vehicle names are poetic labels, while `ship` classifies the resolved shader body into a closed canonical set stored in `render.json` (`structure`): `cellular` (voronoi/worley min-distance loops, F2-F1 walls, per-cell ids), `flow` (fbm/domain-warp/curl advection), `caustic` (sine-accumulator interference webs), `filament` (ridged-noise crests/veins via `pow(1-abs(2n-1))`), `lattice` (regular grid/dot screen), `radial` (polar/kaleido fields), `metaball` (SDF blends/raymarched bodies), or `other`. `judge:diversity` fails any dominant family repeated inside the last 4 shipped findings (regardless of register) and warns inside the last 8. Invert authoring order: choose a structural family missing from the recent window first, then name the vehicle freely.
- **Exception and nuance (presence renders):** raymarched subjects cluster in `metaball` or `other` even when depicting unrelated things, so still rotate the structural family (for example, metaball hull, then flow field, then filament terrain) and also rotate subject kind (`hull`, `ruin`, `flora`, `creature`, `terrain`, `threshold`). On plate-lane renders, pass `ship --plate-subject <kind>` so `judge:diversity` tracks the plate-subject ledger and warns (never fails) on a same-kind repeat inside the last 4.

### 4. Type is fixed; the art is variable

Every clip renders facts through `TypePlate` (identity `Artist — Title` with catalog credit `Label (Year)` lower-left; telemetry Found date + Log ID upper-right; never mix categories) and ends on `CloseCard` at the same lower-left anchor. Timing is prescriptive (identity in ~1s, telemetry staggered, both clear before the drop). You may nudge in-points onto a musical seam via `TypePlate` props, never relocate blocks or hand-roll layout with raw `FloatingType`. Derive all inks (including `CloseCard` via `palette`) from the scene's own palette, never a fixed brand gold. Every string passes `VOICE.md` (`` `Artist — Title` ``, `Found Jun 4`, sentence case, no exclamation marks); render only fields exposed in props.

### 5. Metadata must visibly matter

Facts come strictly from Spotify metadata in props, never from web search:

- **On-screen facts (Spotify-authoritative):** release year and label when present in props; render only exposed fields and never invent one.
- **Spectral creative fuel (never rendered as text):** extracted artwork palette, album/label/track names, energy curve shape, and optional `track.features` (`centroidHz` brightness, `subBassRatio` weight, `highRatio` air, `midFlatness` tonal vs noisy, `onsetRate` busyness). Heavy sub-bass leans dense/heavy; high `centroidHz` leans treble sparkle and fine detail; high `onsetRate` leans busier/snappier; low `midFlatness` leans melodic/fluent; high `midFlatness` leans gritty/dithered. Degrade gracefully when absent.
- **Semantic creative fuel (`track.contextNote` + `track.texture`, never rendered as text):** when present, `track.texture` carries 3–6 sensory/mood pointers alongside spectral features (features = how it sounds; texture = what it evokes). Use both to steer vehicle, texture family, palette lean, and scene concept. **Divergence law:** texture informs rather than templates; never let the same pointer collapse a batch onto one look (doctrine 3 still rules). Record in the run report how both features and texture drove concrete visual choices.
- **Tempo and key:** sync to pipeline-measured BPM (beat-grid aligned); musical key is optional if exposed in props.

### 6. The quad law (no printed rectangle, no porthole)

A `ShaderLayer` must never show its quad as a hard rectangle. Full-bleed backgrounds fill every pixel including the corners with real warm-dark values and need no edge fade. Localized layers (orb, glow, bloom) fade color and alpha to 0.0 before quad edges (`r` reaches `1.41` at corners). Never apply a centred radial fade or tight vignette to a full-bleed background, which turns 1080×1920 into a circular porthole; gentle, off-centre, or directional darkening is fine.

### 7. Motion law (constant global clock; internal deformation for reactivity)

Split motion into two channels:

1. **Global translation:** a continuous, one-way, audio-free constant-speed clock (`u_time`, journey `arc`, steady eased rise). Prefer zero audio on translation. Audio may modulate translation speed only via a small smoothed coefficient (`u_audioSwell`, bar swell, drop, or attacked/decayed envelope) over a dominant positive constant base so velocity never goes negative, never via raw per-beat transients. Keep procedural detail low-frequency enough not to shimmer while travelling, and advance noise phase monotonically.
2. **Internal deformation:** brightness, exposure, glow, width, thickness, threshold, warp amplitude, wall sharpness, curvature, density, and grain carry all audio reactivity in place. Fast bands (`u_kickHit`, `u_snareHit`, `u_audioHit`) bind safely here because in-place deformation never reverses translation (`cookbook.md` gate-safe binding idiom).

Smoothing fixes jitter; sharpening internal material fixes deadness; global clock is the lever for neither. **Gate:** `bun run --cwd packages/video judge:metrics <trackId>` measures short-lag motion reversal alongside WCAG flash safety and fails non-zero if translation snaps back (`detect-beat-pull` gives fast directional feedback on half-res drafts).

**Three-clocks law (presence renders):** beat drives environmental material, phrase drives atmosphere regime, and the subject holds its own audio-free clock. Two measured consequences: (1) give the subject slow, one-way constant drift or parallax (static subjects do not contribute motion); (2) implement any subject breath as internal SDF deformation (radius, curvature, silhouette width, period >= 4s) with amplitude modulated at most <= ~0.4 by `u_audioSwell`, never rate or phase. Include at least one fast environmental accent (`u_kickHit`/`u_snareHit` on a wake, rim, or fixed window cluster) that is spatially coherent and anchored in place (never scattered jumping sparkles).

### 8. Musical cut

Inspect the waveform and choose a 10–30s `--duration-ms` cut that resolves on a drop or just before a transition, never mid-build. 20s is only the fallback. Record the duration reason in your report.

### 9. The music leads, the video follows

Audio reactivity is central, not decorative. **Muted-audio test (applied to the rendered MP4, not stills):** if the clip looks the same muted, it failed. Fix by sharpening in-place material binds (`u_bassFast`, `u_midFast`, `u_trebleFast`, `u_kickHit`, `u_snareHit`, `u_audioHit`, `u_onsetPulse`, `u_sub`, `u_air`, `u_downbeatPulse`) onto structural deformation (warp amplitude, ridge threshold, filament/cell width, wall sharpness), never by adding jerky motion. Operating phrase: audio disturbs the material and moves the picture, and motion only ever glides.

At concept time, write a reactivity map with at least one structural reaction (width, density, radius, scale, thickness, curvature), one light reaction (glow, exposure, climax intensity), and one texture reaction (grain, dither, chroma, edge roughness), confirming any motion bind uses a smoothed envelope. In presence renders, all three reactions live on the environment (fog density, shafts/rim/ignition, grain/dither) plus at least one anchored fast accent.

### 10. The music dictates the shape

Read the energy curve and drop so the single vehicle evolves continuously across density, structure, palette lean, exposure, and framing, easing transitions (`Easing.inOut(Easing.cubic)`). On beat tracks, build a structural arc (reactive scene-change: calm before, vibrant after) so the clip moves through the song rather than twitching in one look.

### 11. Compose to the vehicle's nature (symmetry and centre of gravity)

Conditional disciplines that apply only to vehicles with a centre or axis:

- **Symmetry:** if the vehicle is symmetric (kaleido/fractal fold, radial mandala, mirror-fold, centred concentric/voronoi field), hold that symmetry across the entire clip without drifting off-axis.
- **Centre of gravity:** if the vehicle has a single focal mass, place it dead-centre or decisively off-centre (rule of thirds, corner); slightly off-centre reads as an error.
- **Exemption:** translational or continuous-motion vehicles (horizontal light-front, sideways roll, drifting field) have no single centre or symmetry axis; do not manufacture one.
