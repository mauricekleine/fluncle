# Video variants and on-the-fly transforms

How one finding's footage reaches every surface (web Stories, the `/log` page, `radio.fluncle.com`, YouTube, TikTok) from the fewest stored files. The short version: **store two masters per finding, derive every other shape on the fly with Cloudflare Media Transformations (MT).** This is the decision record the render pipeline, `media.ts`, the presign allow-list, and the catalogue backfill build against.

## The three cost tiers

Each variant is produced at the cheapest tier that can make it:

1. **Re-render in Remotion** — minutes of GPU, a stored R2 file. The only things that genuinely need this are baked **pixels**: the aspect (a portrait composition vs a landscape one) and the baked **text** (the TypePlate identity/telemetry + CloseCard, present or absent).
2. **Cloudflare Media Transformation** — free, on the fly, no stored file. Derives the resolution ladder, the poster frame (`mode=frame`), an aspect crop (`fit=cover`), and audio removal (`audio=false`), all from one stored master, with the input asset cached across variants.
3. **Browser overlay** — free, no file. On Fluncle's own DOM surfaces (`/log`, radio) the page draws its own metadata over clean footage, so those surfaces never need a baked-text file.

Audio is never a render and never needs its own file. Orientation is never a render when a square master exists. Text is the only thing that ever forces a second render.

## The two stored masters

Per finding, in `found.fluncle.com/<log-id>/`:

- **`footage.mp4`** — square `1920×1920`, audio, **clean (no text overlay)**. The source master. Nothing plays it as a square; MT crops it to portrait or landscape and strips its audio on demand. It must be clean because baked text cannot survive a crop (see below).
- **`footage.social.mp4`** — portrait `1080×1920`, audio, **baked text** (TypePlate + CloseCard). The playable social cut: the homepage Stories experience, YouTube as-is, and TikTok with audio stripped.

TikTok receives `footage.social.mp4` through an `audio=false` Media Transformation; no separate silent master is stored.

`cover.jpg` is the profile-grid cover. `poster.jpg` is the stored frame from 80% of the footage; `/log` serves it through Cloudflare Images at the pane’s poster width with `format=auto`, using an even-height center crop for squared footage and preserving the stored aspect for legacy footage.

### Render-flag provenance (`render.json` `variants`)

Plate-lane bundles include `plate.png` and `plate.background.png`, uploaded before composition so re-renders and live replay use durable `found.fluncle.com/<logId>/plate*.png` R2 URLs. Two framing consequences of the two-master model for plate compositions: the square master must cover-fit a portrait plate (it center-crops top/bottom), and the site's Stories player shows an MT portrait crop OF that square — a double crop ≈ a center-zoom. The doctrine's safe-zone law (fluncle-video cookbook, §the plate lane) exists for exactly this: the subject's essential silhouette + landing point must survive the center-crop chain.

The two masters are the **same composition + props** rendered with **different flags** — `footage.mp4` is `{ aspect: "square", hideOverlay: true }` and `footage.social.mp4` is the portrait default `{ aspect: "portrait", hideOverlay: false }`. Those flags live in the render scripts, not the bundle, so the stored bundle alone would naively re-render the portrait cut. The bundle `render.json` therefore records a `variants` map keyed by output filename → its render flags:

```jsonc
"variants": {
  "footage.mp4":        { "aspect": "square",   "hideOverlay": true },
  "footage.social.mp4": { "aspect": "portrait", "hideOverlay": false }
}
```

This makes `render.json` self-describing: a future clean re-render from source is `render(composition, props, variants["footage.mp4"])` for the square master (and `variants["footage.social.mp4"]` for the social cut), so it can't accidentally reproduce the wrong cut. Every writer of the bundle `render.json` derives `variants` from one shared helper (`buildVariants()` in `packages/video/src/remotion/variants.ts`) so the canonical flags can't drift; a writer that produces only one master records only that master's entry.

## What MT derives on the fly

All from the square `footage.mp4` master unless noted. URL construction lives in `apps/web/src/lib/media.ts` (the existing resolution-ladder + poster deriver extends to these); option strings:

- **Landscape clean** (radio desktop, and `/log` desktop at its pane's rung): `fit=cover,width=1920,height=1080`
- **Portrait clean** (radio mobile, and `/log` mobile at its pane's rung): `fit=cover,width=1080,height=1920`
- **Audio-stripped** (TikTok, from `footage.social.mp4`): `mode=video,audio=false,width=1080` (bare `audio=false` collapses the output to ~202px and TikTok rejects it — the `mode=video,width=1080` is required, not decorative)
- **Resolution ladder** (any surface): `width=360|480|720|1080`
- **Poster frame**: `mode=frame,time=<t>`

Crop widths and heights are rounded to the nearest even pixel for videos, clips, and poster frames; a 720-wide landscape crop is 720×406, and a 480-wide portrait crop is 480×854. The native widths above are the crop's ceiling, not what every surface asks for. The DOM surfaces measure the pane they actually paint into and request the ladder rung that covers it (`useResponsiveWidth`): Stories sizes its full-screen reel, and `/log` sizes its `min(100%, 19rem)` plate pane — so a phone on `/log` fetches a 720-wide crop, not the native 1080×1920. Only radio's genuinely full-bleed head takes the native width. When a load WEDGES, the stall watchdog steps that rung one rung DOWN the same ladder (`stepDownRenditionWidth`) rather than falling back to the raw master: a stall is a bytes problem, and the master is the heaviest object in the bundle. Cloudflare Media Transformations must be enabled for the zone; this is a zone setting with no Wrangler binding switch. On `/log` and Stories, a transform error steps down to the next smaller rendition; if the 360-wide rendition also fails, the player stops requesting video and shows its poster. Stories uses the master only when the track has no Log ID from which to derive a rendition.

The `/log` poster is the pane's first paint. `videoPosterImage` transforms the owned `poster.jpg` through `/cdn-cgi/image`, so the poster uses edge-cached AVIF/WebP rather than a live Media Transformations frame. Its source carries `?v=<videoSquaredAt epoch>` (default `1`) to re-key the image rendition after a re-render. The route preload uses `firstPaintFootagePoster`, matching the component's unmeasured portrait URL byte for byte. The poster stays one rung below the pane's clip width when a stalled clip steps down. A failed transformed image falls back to the existing MT frame poster, then the album cover; an `Image` probe advances that chain for both the video poster and the image-only branch. Preload only when footage exists.

Cost is negligible: MT bills $0.50 per 1,000 monthly **unique** transformation operations with 5,000 free per month, so with `Cache Everything` + a long TTL on the MT URLs, each unique crop is one billed op per month and we likely never leave the free tier.

## Surface → asset map

The governing principle: **Stories are a social-post format (text baked in); `/log` and radio are archive/player surfaces where the page owns the chrome (clean footage, responsive orientation).**

| Surface               | Asset                                                      | Orientation                                          |
| --------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| Homepage feed Stories | `footage.social.mp4`                                       | portrait, always (Stories = a social post)           |
| `/log/<id>` page      | square master, MT-cropped                                  | landscape on desktop, portrait on mobile             |
| `radio.fluncle.com`   | square master, MT-cropped                                  | full-screen landscape on desktop, portrait on mobile |
| YouTube Shorts        | `footage.social.mp4`                                       | portrait, pushed as-is                               |
| TikTok (via Postiz)   | `footage.social.mp4` + `mode=video,audio=false,width=1080` | portrait, silent so the operator adds TikTok audio   |

Postiz's dated `/posts` read requires both ISO date bounds and can return unescaped control characters inside JSON strings, so social URL capture parses it leniently and treats an unreadable response as pending. Published YouTube posts provide a video id and watch URL; Fluncle stores the canonical Shorts URL. Finished TikTok inbox drafts keep a placeholder release URL, so capture reads the native id from Postiz's `/missing` endpoint and builds the permalink. Instagram Reels carry a Graph API permalink in `releaseURL`; their shortcode cannot be rebuilt from the numeric media id, so capture keeps that URL verbatim. Missing post data remains pending for the next sweep.

Consequence to confirm in the UI slice: today `/log` plays the text portrait; under this model `/log` plays the **clean** crop (the page already shows the Log ID, prose, and metadata, so the overlay is redundant there). The desktop landscape is the deliberate "show off the asset" moment.

## The square-crop quality dial

`fit=cover` is a **center crop**. A `1920×1920` square keeps both the `1080×1920` and `1920×1080` crops at native resolution (no upscale), but only the center "plus/cross" of the square is ever seen — the four corners never appear in either crop. So compositions destined for cropping must keep their centre of gravity centered.

A center-crop is **not** the bespoke 16:9 reflow a dedicated landscape render produces. For abstract shader vehicles (fbm/flow/voronoi fields) the crop reads beautifully; for vehicles with a strong off-centre subject it can feel arbitrary. Play it by ear: when a crop fails the eye test, render a dedicated **`footage.landscape.mp4`** (landscape, clean, audio) for that finding. It uploads beside the masters (`apps/web/src/lib/server/video-bundle.ts`), but no surface reads it yet: `media.ts` still serves the cropped square, so a surface preferring it is the unbuilt half of the escape hatch. That file is the escape hatch, not the default.

## Optional stored variant cuts

Beyond the two masters, the bundle may carry up to three EXTRA rendered cuts — escape hatches for the findings where a Media Transformation crop isn't good enough. They are **optional and dir-convention**: `ship` packages one only when its source file is already on disk (it never fabricates a cut), and `fluncle admin tracks video` presigns and uploads only the files the bundle actually contains, so a finding without them uploads exactly as before. When present, each lands at `found.fluncle.com/<log-id>/<name>` beside the masters:

- **`footage.notext.mp4`** — the portrait cut, CLEAN (no baked text). The text-free sibling of `footage.social.mp4` for a surface that wants portrait footage but draws its own chrome.
- **`footage.landscape.mp4`** — a bespoke landscape render, CLEAN. The escape hatch above: a dedicated 16:9 reflow for a finding whose off-centre subject the square centre-crop mangles.
- **`footage.landscape.social.mp4`** — a bespoke landscape render with BAKED text. Landscape where the page does not own the chrome.

The full presigned upload field set (`footage`, `footage-social`, `footage-notext`, `footage-landscape`, `footage-landscape-social`, `poster`, `cover`, `plate`, `plate-background`, `note`, `composition`, `props`, `render`, `intent`, `metrics`, `scene`) lives in `@fluncle/contracts/video-bundle` (`VIDEO_ARTIFACTS`, `packages/contracts/src/video-bundle.ts`), and the CLI's `--dir` resolves the conventional filenames in `runTrackVideo` (`apps/cli/src/cli.ts`). `footage` is required unless the upload is plates-only or passes `--allow-partial`, and a footage upload also needs the re-render contract (`composition`, `props`, `render`) unless `--allow-partial` (`RERENDER_REQUIRED_ARTIFACTS`, `@fluncle/contracts/video-bundle`); the rest ride along when present.

## Constraints and watch-items

- **MT input ≤ 100 MB, output ≤ 1 min, input must be MP4 H.264 + AAC/MP3.** A `1920×1920` master is heavier than a portrait one, so keep its CRF in check — the existing masters already flirt with the cap.
- **Crop is centered only** — no focal/gravity control is confirmed for video MT, so off-centre action means a re-render, not a crop.
- **Square comps must read at 1:1** — the square render has to look composed as a square, not a stretched portrait, for the crops to hold.

## Re-shipping and cache purge

Media Transformation renditions retain their own cache keys after a master is overwritten. Re-key them through the `?v=<vintage>` token; zone purge handles only the bare R2 objects. `apps/web/src/lib/media.ts` handles both mechanisms:

- **The `?v` vintage token — the only reliable rendition eviction.** Every transform source carries `?v=<vintage>`: per finding, the epoch of `videoSquaredAt` (`videoVersion()`; clips use `updatedAt`), which every squared re-upload bumps — a normal re-ship mints new transform URLs and MT derives fresh, with nothing to purge. Masters that predate the two-master layout fall back to the catalogue-wide `TRANSFORM_VERSION` constant; bumping that constant re-keys every legacy rendition at once. R2 ignores the query string, so only the cache key changes, never the bytes fetched.
- **`videoPurgeUrls` + the zone purge-by-URL API — the bare-object eviction.** The bare R2 object URLs (both masters, `poster.jpg`, `cover.jpg`) carry no `?v`, so `videoPurgeUrls` builds the exhaustive URL set for a re-shipped finding and the zone purge evicts them at the edge. A hostname-scoped purge of the media zone is the blunt manual fallback when the exact URL set is in doubt — it clears the zone edge, though never MT's internal rendition cache, which only the vintage token re-keys.

## Edge caching on found.fluncle.com

Edge and browser caching on `found.fluncle.com` comes from Cloudflare Cache Rules configured in the Cloudflare dashboard for that zone. They are not in this repo; read or change them there.

- **Masters: edge 30 days, browser 1 day.** `footage.mp4`, `footage.social.mp4`, `poster.jpg` and `cover.jpg`. The long edge TTL is safe only because finalize and `purge_video` purge these exact URLs through `videoPurgeUrls`, and a clip re-cut purges its own through `clipPurgeUrls`. A path written outside those flows stays stale at the edge for up to 30 days unless purged by hand.
- **Other media, matched by file extension: edge 1 day, browser 1 hour.** This covers album and artist masters under `albums/` and similar owned images.
- **Excluded from caching:** `/cdn-cgi/` (Media Transformations and Images keep their own cache, keyed by `?v`), `plate.png` and `plate.background.png`, and `set.mp4`, which exceeds the 512 MB per-object cache limit on the Free plan.
- **404s are cached for the same TTLs.** The rules set no status-code TTL override, so a request for a master before its upload lands can pin a 404 at the edge for up to 30 days. Purge the URL after a late upload; the finalize purge already does this for finding masters. A status-code TTL in the same Cache Rule would shorten or disable caching of error responses.
- **`found.fluncle.com/robots.txt` is an R2 object** in the `fluncle-videos` bucket, not served by the web app. Edit it by uploading the object.

## Layout compatibility

`video_squared_at` is the per-finding layout signal. When set, `footage.mp4` is the clean square master and `footage.social.mp4` is the portrait social cut. When null, consumers use the single-file compatibility layout. Upload finalization sets the signal only when both two-master artifacts are present.
