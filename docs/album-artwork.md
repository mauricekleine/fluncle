# Album and artist artwork

Fluncle keeps one bounded display master per album or artist in R2. The web Worker sizes JPEG thumbnails from that master on demand. [Label logos](./label-entity.md) use the same delivery path. [Video rendering](./video-variants.md) has a separate, ephemeral high-resolution path.

## The master model

- **One derivative per entity**, stored world-readable at `albums/<slug>.<ext>` / `artists/<slug>.<ext>` in the existing `fluncle-videos` bucket (behind found.fluncle.com) — no new bucket, the label-logo precedent.
- **Capped at 1200² on the longest side.** Every source is REQUESTED at a ≤1200 rendition (the substitution/thumbnail IS the downscale — no local resize), and a byte-level dimension read (`readImageSize` in `cover-masters.ts`) REJECTS anything larger before the R2 put. The two together make "no un-downscaled original in R2" structural, not aspirational.
- **The 3000² original is never stored or served.** The video render still fetches Apple's full-res at render time, in-memory, never persisted (U3a's `artworkMaxUrl`). Stored 1200 for the web, ephemeral 3000 for the films.

### The REF-05 line

REF-05 keeps third-party full-resolution copyrighted media out of the world-served bucket. Store only the ≤1200² display derivative; fetch full-resolution Apple artwork ephemerally for video rendering.

## The source ladder (best source wins)

The `backfill_cover_masters` sweep (`apps/web/src/lib/server/cover-masters.ts`) resolves each entity up its ladder, stamping `image_source`:

**Album:**

1. **`apple`** — Apple's STORED artwork template (`albums.artwork_url_template`, written by U1), substituted to ≤1200 and native-clamped by `appleArtworkUrl`. No live Apple API call; no local resize.
2. **`coverart`** — Cover Art Archive by MB release. The crawler stores a `coverartarchive.org/release/<mbid>/front-500` URL on catalogue rows; the sweep requests `front-1200` (CAA's own ≤1200 thumbnail).
3. **`spotify`** — the stored `tracks.album_image_url` (i.scdn.co) at its largest 640 prefix. The floor.

A transient source failure (5xx/429) falls through to the next rung; if no rung resolves, the album stays retryable (`failed`, not `none`).

**Artist:**

1. **`spotify` or `deezer`** — the stored `artists.image_url` (Spotify oEmbed's 640px `i.scdn.co` rendition or Deezer's `picture_xl`). The source host determines `image_source`; the owned master remains a bounded display derivative. Raw source URLs are served until the owned master exists, so both hosts are allowed by the web image policy. This is the only artist rung today. An Apple artist-artwork template would slot in above.

An entity with no usable source is terminal `image_state='none'` and falls through to the raw URL — nothing regresses.

## Serving artwork

The default URL for a resolved JPEG on the web, in the API and in feeds looks like this.

```text
https://www.fluncle.com/artwork/640/albums/<slug>.jpg?v=<image_updated_at_epoch>
```

- `ownedCoverUrl`, `labelLogoUrl` and `albumCoverAtSize` select 64, 128, 300 or 640px. Preloads and responsive candidates use the same URLs. The mobile app reads the 640px URL directly. Unresolved covers retain the Spotify, Deezer or Cover Art Archive source and its available sizes.
- The web Worker accepts only GET and HEAD for these widths, a JPEG key under `albums/`, `artists/` or `labels/`, and a numeric version. On a Cache API miss it reads the public bucket binding directly, checks the byte and dimension bounds, and downsizes with Photon in WebAssembly. It preserves aspect ratio, skips upscaling and keeps the master bytes if re-encoding costs more. There are no database reads, derivative writes, catalogue backfills or Cloudflare Images calls on this path.
- Successful responses cache for a week. Each width and version has its own cache entry. Replacing a master bumps `image_updated_at` and changes every URL. A missing timestamp uses version 1. Edge eviction only causes another resize on the next request.
- XML sitemaps and extra-large artwork link to the [edge-cached R2 master](./video-variants.md#edge-caching-on-foundflunclecom) with the same version. Non-JPEG images also use the master directly, preserving transparency and animation. They have no synthetic width candidates.
- On missing or unsupported data, a read failure or a codec error, the Worker returns an uncached redirect to the versioned master. The document capture listener also retries failed thumbnails directly without a srcset, even before hydration. `TrackArtwork` owns its own retry and shows the eclipse if the master fails.
- Account portraits use versioned `avatars/<session-user-id>.<ext>` URLs directly. The upload route checks origin, CSRF, MIME, size and dimensions (up to 512px). Reads unwrap old portrait URLs without rewriting account records. Removing a portrait clears the database URL.

## The sweep (agent-tier, Worker-paced)

`backfill_cover_masters` (agent tier, the `backfill_label_images` precedent) drains a bounded `pending` worklist per kind, slug-cursored, with per-entity reliability on the row (`image_state` / `image_attempted_at` / `image_failures`). The on-box `fluncle-cover-masters` host timer (60m) runs both kinds per tick. Repo half ships; box enable is operator-gated — see [docs/agents/hermes/cover-masters-timer/README.md](./agents/hermes/cover-masters-timer/README.md).

```bash
fluncle admin backfills cover-masters --kind album  --dry-run   # eligible ALBUM worklist; no writes
fluncle admin backfills cover-masters --kind artist --dry-run   # eligible ARTIST worklist; no writes
```

### The operator heal (`--retry-none`)

`--retry-none` heals terminal `image_state='none'` rows with a usable source: an Apple template with positive dimensions, a Cover Art Archive release-front or Spotify track cover for albums, or an accepted Spotify or Deezer image for artists. Rows referenced by public findings (`findings.log_id is not null`) come first, then slug order within each tier. Each call re-queues a bounded batch, resets its failure counters and attempt stamps, and walks exactly those rows to mint owned masters. The CLI keeps retry mode on every call and carries a cursor containing the finding tier and slug through the run. Rows attempted within the six-hour cooldown are excluded, so repeated runs advance past rows that fall back to `none`. Dry runs write nothing and report the selected slugs in both `requeued` and `resolved`.

Artist `image_state` is shared with the artist-image backfill: `pending` with a NULL `image_url` means image discovery is still pending. Cover-master worklists exclude these artists and leave their state for that backfill to resolve.

```bash
fluncle admin backfills cover-masters --kind album --retry-none --dry-run   # what WOULD re-queue
fluncle admin backfills cover-masters --kind album --retry-none             # heal: re-queue + re-walk
```

## Operator verification

Use a resolved JPEG and its current version from the findings API. Request the same URL twice from the same location and check for a JPEG response and an `x-edge-cache` hit once the cache write completes.

```bash
curl -sSI 'https://www.fluncle.com/artwork/128/albums/<slug>.jpg?v=<epoch>'
curl -sSI 'https://found.fluncle.com/albums/<slug>.jpg?v=<epoch>'
```

Check fresh API, HTML and sitemap responses for the absence of `/cdn-cgi/image/`. Old cached pages, saved URLs and external crawlers can still request historical transforms while the zone accepts them. Compare Images Transformed usage over the next complete billing month and monitor Worker CPU and R2 reads on cache misses. The separate `/cdn-cgi/media/` video path remains in use.
