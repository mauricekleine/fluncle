# Surfaces Doctrine

The canonical map of every place Fluncle is reachable across the Galaxy — web routes, subdomains, the public API, the feeds, the agent-discovery maps, the delegated DNS zone, the SSH terminal, the MCP server, the CLI, and the on-box Hermes crons — and the checklist for wiring a new one in.

Every route that emits JSON-LD through `head().scripts` must use `jsonLdScript` from `apps/web/src/lib/json-ld.ts`. TanStack inserts script children as raw HTML, and `JSON.stringify` alone leaves a stored `</script>` breakout possible in untrusted titles or notes. The serializer escapes `<`, `>`, `&`, U+2028, and U+2029 as JSON Unicode escapes while preserving the data parsed by JSON-LD readers. The enforced CSP does not prevent this breakout, so this serializer is the security boundary for inline structured data.

## 1. The registry is the source of truth

Every surface is **one entry in `@fluncle/registry`** (`packages/registry/src/index.ts`) — a pure, typed catalog (`SURFACES`) plus a few selectors over it (`liveSurfaces`, `surfacesForContext`, `surfacesByWeight`, `surfacesByKind`, `statusProbes`, `cronSurfaces`). It is data, not a route table and not a secrets inventory: internal IPs, op-paths, and credentials never go in it.

The point is that one entry **fans out** — but the fan-out is only partly mechanical today, and knowing which half you are in is the difference between a one-line change and a forgotten consumer:

- **Automatic** (reads the catalog at runtime, so a new entry appears with no second edit): the `/status` health board (`getStatusCronConfig()` in `apps/web/src/lib/server/status.ts` builds compact row metadata for the route loader from the registry's `publicStatusCronSurfaces()`; each row's label comes from the surface's `title`/`statusDescription`), the MCP `get_status` service labels and the CLI `fluncle status` labels (both `liveSurfaces()`), and the post-deploy probe (`liveSurfaces()` / `statusProbes()`).
- **Hand-honoured** (the registry states the intent; a human still wires the consumer): the §2/§3 tables in this doc — now guarded by a parity test, see §2 — the box-side per-cron freshness prober (`AUTOMATION_CRONS` in `docs/agents/hermes/scripts/fluncle-healthcheck.ts`, a hand mirror of `cronSurfaces()` that `hermes-healthcheck-coverage.test.ts` fails the build on when a cron is missing or retired), the rave terminal menu (a hand-written Go slice, `menuItems()` in `apps/ssh/main.go`), the CLI help surface (hand-authored in `apps/cli/src/cli.ts`), the homepage nav + dev-row (its own model, `apps/web/src/lib/nav-model.ts`), `llms.txt` (`lib/server/agent-discovery.ts`), and the sitemap (`lib/server/sitemap-data.ts`, whose hubs are enumerated in code). `surfacesForContext` / `surfacesByWeight` / `surfacesByKind` exist for exactly these and have **no consumer outside the registry package yet**, so a `web`/`ssh`/`cli` weight is a declaration of prominence, not wiring.

This doc is organized around the registry's own shape: its `SurfaceKind` families (§2) and its per-context `SurfaceWeight` matrix (§3).

One class stays out by design: the **live glass and its phone remote** (`packages/live`, on `:4173` / `:4180`) are LAN-local operator surfaces — reachable only on the show network, never public — so per [live-show-setup.md](./live-show-setup.md) they are intentionally absent from `@fluncle/registry`; the `run_show` orchestrator that raises them registers as a local-exec op instead ([naming-conventions.md §7](./naming-conventions.md#7-local-exec-ops-the-registrys-non-http-tail)).

Each entry carries: a stable `name` (unique, e.g. `web.log`, `api.tracks`), a `kind`, a `weights` matrix (per-context prominence — see §3), the address it lives at (`url` / `route` / `subdomain` / `command`, populated per kind), `exposedContent` (what it serves, in plain words), and — where applicable — `apiFormat`, a `probeConfig` (how `/status` checks it), a `discoveryUrl` (what advertises it), `pending` (pre-staged but dark — see §3.5), and `operatorNotes` (tier, caveats, where the source lives; never secrets).

## 2. The surface inventory, by kind

Hand-maintained against the `SURFACES` catalog — nothing generates these tables — but **enforced**: `doctrine-parity.test.ts` requires every non-pending registry surface to appear in this inventory. Each row is the registry `name`, its address, and what it exposes; the **Weight** column is the surface's prominence in its **home context** — the display context where it most naturally lives (web routes / subdomains / API / feeds / discovery / MCP / DNS rank in `web`; the SSH surface in `ssh`; CLI verbs in `cli`; crons in `status`). The full per-context matrix is §3. Keep this table in step with the catalog when you add or change an entry.

### Web routes — pages on `www.fluncle.com`

The root head supplies `twitter:card` only. Do not add site-wide `twitter:title`, `twitter:description`, or `twitter:image`: X prefers those tags to a page’s Open Graph tags, so root values would override page-specific link previews. The home page, `/findings`, `/mixtapes`, `/fresh`, `/tracks`, `/search`, the `/artists`, `/labels` and `/albums` indexes, the `/log`, `/logbook/<sector>`, `/galaxies/<slug>` and `/docs` pages, and the artist, label, album and track pages set that trio at route level instead (`twitterCardMeta` in `lib/page-meta.ts` for the first three); every other page relies on X falling back to its Open Graph tags. The artist, label, album and track pages build their `<title>` and meta description in `lib/page-meta.ts`: the title names what the page holds (`<Name>: drum & bass tracks and releases · Fluncle`, an album's artist and year, a track's year) and drops its descriptor to stay within 60 characters, and the description leads with whole sentences of the entity bio, then adds the page's facts (track counts, findings recommended by Fluncle, label artists, an album's tracklist) within 160 characters. Their `og:` and `twitter:` tags reuse the same two strings, and the oEmbed `title` for an artist, label or album link uses the same page title builder. Paged variants keep `, page N: <names>`, and the names read as a range (`Anchor to Zebra`) only when the page is sorted by name; any other order lists the first two (`Zebra, Anchor and more`). The root `og:image` carries no `og:image:*` structured properties either: the router dedupes head tags by property, so a page that sets its own `og:image` would leave the root's width, height or alt in front of it, and Open Graph parsers read those as an image with no URL. A page that wants dimensions or alt text declares them right after its own `og:image`. Meta's crawler (`meta-externalagent`) requests `/track/null` as an image after about half of its track-page fetches even though no rendered page contains `null`, at the same rate before and after this rule landed. `server.ts` answers `/track/null` and `/log/null` with a cached `410 Gone` before the router renders anything. `/album/null`, `/artist/null` and `/label/null` stay routed because a real slug can be `null`. Pages that show the Fluncle cover (home, `/docs`, `/status` and the static pages) spread `fluncleCoverImageMeta` from `lib/cover-meta.ts`, which carries the cover's `og:image`, its 1254×1254 size and alt text in that order. Update `/privacy`’s static last-updated date whenever its policy text changes; the fixed value also keeps server and client rendering identical.

| Surface          | Route         | Exposes                                                                                                                                                                                                                                                                                                                                                                                                                                        | Weight    |
| ---------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `web.home`       | `/`           | the front door — search with real example queries, one edited lead finding, the newest findings, what just came out, and the four routes into the wider archive                                                                                                                                                                                                                                                                                | primary   |
| `web.findings`   | `/findings`   | the archive — every certified finding, newest first, cover-led                                                                                                                                                                                                                                                                                                                                                                                 | primary   |
| `web.log`        | `/log`        | the log index + `/log/:logId`, one finding's permanent home (the Log ID resolves here)                                                                                                                                                                                                                                                                                                                                                         | primary   |
| `web.logbook`    | `/logbook`    | Fluncle's Logbook — the voyage as a first-person travelogue + `/logbook/:sector`, one sector-day written up                                                                                                                                                                                                                                                                                                                                    | primary   |
| `web.mixtapes`   | `/mixtapes`   | Fluncle's own DJ mixtapes — each a checkpoint set with an F-marked Log ID                                                                                                                                                                                                                                                                                                                                                                      | primary   |
| `web.galaxy`     | `/galaxy`     | the Galaxy game — the 8-bit fly-to-every-banger arcade front door (also at `galaxy.fluncle.com`)                                                                                                                                                                                                                                                                                                                                               | primary   |
| `web.about`      | `/about`      | who Fluncle is, what the Galaxy is, how to read a Log ID                                                                                                                                                                                                                                                                                                                                                                                       | secondary |
| `web.newsletter` | `/newsletter` | the newsletter archive + `/newsletter/:number`, one past edition on the web                                                                                                                                                                                                                                                                                                                                                                    | secondary |
| `web.docs`       | `/docs`       | the Fumadocs developer docs + `/docs/api`, the embedded Scalar API reference                                                                                                                                                                                                                                                                                                                                                                   | secondary |
| `web.status`     | `/status`     | the public service-health dashboard — uptime per service, recent events                                                                                                                                                                                                                                                                                                                                                                        | secondary |
| `web.reach`      | `/reach`      | the public reach page — Fluncle's numbers across every platform over time, grouped as the crew (audience) + the reach (consumption); no KPI hero                                                                                                                                                                                                                                                                                               | secondary |
| `web.radio`      | `/radio`      | the cycling observation station — Fluncle's spoken field observations on a loop (also at `radio.fluncle.com`)                                                                                                                                                                                                                                                                                                                                  | secondary |
| `web.artist`     | `/artists`    | one index of every drum & bass artist Fluncle holds, most tracks first by default (A–Z and latest-release orders too) + `/artist/:slug` — one artist's page: its findings, its identity links, and the rest of its catalogue                                                                                                                                                                                                                   | secondary |
| `web.labels`     | `/labels`     | one index of every drum & bass record label Fluncle holds, most tracks first by default (A–Z and latest-release orders too) + `/label/:slug` — one imprint: its findings, its artists, the rest of its catalogue                                                                                                                                                                                                                               | secondary |
| `web.albums`     | `/albums`     | one index of every drum & bass album Fluncle holds, most tracks first by default (A–Z and latest-release orders too) + `/album/:slug` — one record: its findings, its artists, and the label it came out on                                                                                                                                                                                                                                    | secondary |
| `web.fresh`      | `/fresh`      | what just came out — every drum & bass track released in the trailing 30-day window, freshest first; findings in full voice, the rest in the unlit register (release-dated, never found-dated)                                                                                                                                                                                                                                                 | secondary |
| `web.tracks`     | `/tracks`     | every track (findings + catalogue), newest first, filterable by year, tempo, key, label, galaxy; pages 1–5 indexable, deeper pages and filters `noindex, follow`. Its detail page `/track/:trackId` is the archive recording's own destination (permanent primary key; a certified row 301s to `/log`), indexed on an evidence gate that the sitemap reads from the shared SQL expression — see [track-destination.md](./track-destination.md) | secondary |
| `web.search`     | `/search`     | search the archive — one `?q=` carries a coordinate, an entity name, a natural-language filter, or a sonic reference; the answer is server-rendered from the URL, so a result set is shareable and reload-safe; bare surface indexable, any `?q=` `noindex`                                                                                                                                                                                    | primary   |
| `web.galaxies`   | `/galaxies`   | the browse-by-feel lens — the archive grouped into operator-named sonic galaxies + `/galaxies/:slug`; dark until the operator names the whole map                                                                                                                                                                                                                                                                                              | secondary |
| `web.account`    | `/account`    | the signed-in account door — a listener's Galaxy progress, saved findings and sets, submissions, and settings (a workstation; `noindex`, so it is not in the sitemap)                                                                                                                                                                                                                                                                          | secondary |
| `web.identity`   | `/identity`   | the identity lookup door + `/identity/:key` — one recording's identifiers and platform links, each saying whether Fluncle found it, looked and found nothing, will not look, or hands out no such link (the door is indexable + sitemapped; the keyed answers are `noindex, follow`)                                                                                                                                                           | tertiary  |
| `web.pipeline`   | `/pipeline`   | the Galaxy factory — a draggable map of a finding's whole life, from the first CMD+F through the enrichment sweeps to the launch into the Galaxy (`noindex`)                                                                                                                                                                                                                                                                                   | tertiary  |
| `web.privacy`    | `/privacy`    | the privacy policy                                                                                                                                                                                                                                                                                                                                                                                                                             | tertiary  |
| `web.terms`      | `/terms`      | the terms of use                                                                                                                                                                                                                                                                                                                                                                                                                               | tertiary  |

On `/fresh`, tracks from one record fold into one release; a record whose tracks have different release dates appears in each corresponding rolling week with only that week's tracks. The browser marks releases newly shown since the previous sitting by stable release key, rather than release date, because a late crawl can reveal an older release. The baseline stays fixed across reloads during one sitting and lives only in browser storage; no account or server read is involved.

### Subdomains — sibling hosts on the same Worker

| Surface            | Host                  | Exposes                                                                                                                                    | Weight    |
| ------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `subdomain.galaxy` | `galaxy.fluncle.com`  | the Galaxy game's front door (root rewrites to `/galaxy`); other paths 308 to www, except runtime resources; non-root HTML carries noindex | primary   |
| `subdomain.radio`  | `radio.fluncle.com`   | the observation station (root rewrites to `/radio`); other paths 308 to www, except runtime resources; non-root HTML carries noindex       | secondary |
| `subdomain.found`  | `found.fluncle.com`   | the R2 media zone — each finding's video bundle + mixtape audio + the `/cdn-cgi/media` transform base                                      | tertiary  |
| `subdomain.dig`    | `dig.fluncle.com`     | the delegated DNS zone's host label (see `dns.zone` for the resolver)                                                                      | tertiary  |
| `subdomain.status` | `status.fluncle.com`  | the status host (root serves `/status`); other page paths redirect to www                                                                  | tertiary  |
| `subdomain.onion`  | `…kqo33fyppkqd.onion` | the Tor onion mirror of `www.fluncle.com` — the archive, API, RSS, and MCP over Tor                                                        | tertiary  |

### API — the public `/api/v1` surface

The `/api/v1/status` resource is public and emits only public service fields; `secondsSinceProberReport` must follow the healthcheck prober’s own `hermes` report, since another service can report recently while the prober is silent. File-route carve-outs mount the same handler at `/api/*` and `/api/v1/*` so POST bodies survive; oRPC operations have only the versioned mount.

Cross-origin browser reads are derived from the composed oRPC router: only unauthenticated GET operations receive `Access-Control-Allow-Origin: *`, including error responses and preflights. The matcher excludes `get_replica_token` because it returns a device credential, `get_current_private_user` because a cross-origin request without its session cookie would falsely report no user, and `list_digest_follows` because it returns one signed-link recipient's follows. An unrecognized path, authenticated operation, or write receives no CORS allowance.

All `application/json`; the OpenAPI document at `/api/v1/openapi.json` advertises them.

The oRPC Zod schemas in `packages/contracts/src/orpc` own wire response shapes; `packages/contracts/src/index.ts` derives response DTOs from them with type-only imports so the CLI and Raycast do not load Zod. Request DTOs remain typed send shapes because some boundary schemas deliberately accept `unknown` before server validation. The Go SSH app cannot import the TypeScript package: keep its `submissionRequest` and `newsletterRequest` structs in step when those request shapes change.

The shared oRPC mount preserves the API's `{ code, message, ok: false }` error body and excludes `/admin/*` from the public OpenAPI document. Its cross-origin allowance comes from public read contracts; authenticated responses and live or principal-specific reads use `no-store`. Unexpected server faults go to private diagnostics while anonymous callers receive a generic error. The CLI device grant accepts only Fluncle's first-party client id and mints a normal user session, separate from both admin bearer tokens. Browser session-cookie caching lasts at most 60 seconds; authorization still reads the user's current status and verified-email state from the database on each request.

Backfill query controls stay optional strings in the contracts because their handlers parse and clamp malformed values without returning 400. Ops that also accept box-supplied evidence use oRPC's detailed input structure to carry query controls and a bounded body together.

| Surface                 | Route                       | Exposes                                                                                                                                          | Weight    |
| ----------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `api.findings`          | `/api/v1/findings`          | the feed as JSON — findings and published mixtapes, newest found first, cursor-paginated (limit max 48, cursor)                                  | primary   |
| `api.tracks`            | `/api/v1/tracks`            | every track Fluncle holds as JSON, newest release first, numbered pages (page); tri-state `certified` filter                                     | primary   |
| `api.track`             | `/api/v1/tracks/:idOrLogId` | one finding or mixtape by Spotify id or Log ID                                                                                                   | secondary |
| `api.tracks.random`     | `/api/v1/tracks/random`     | one finding at random                                                                                                                            | secondary |
| `api.fresh`             | `/api/v1/tracks/fresh`      | what just came out — the newest releases over a 30-day window (release-dated), flat (limit max 100)                                              | secondary |
| `api.mixtapes`          | `/api/v1/mixtapes`          | published mixtapes as JSON                                                                                                                       | secondary |
| `api.albums`            | `/api/v1/albums`            | every album in the archive, alphabetical + paginated, plus `/api/v1/albums/{slug}` for one album's identity, cover, and counts                   | secondary |
| `api.artists`           | `/api/v1/artists`           | every artist in the archive, alphabetical + paginated, plus `/api/v1/artists/{slug}` for one artist's identity, finding count, and track count   | secondary |
| `api.labels`            | `/api/v1/labels`            | every label in the archive, alphabetical + paginated, plus `/api/v1/labels/{slug}` for one label's identity, lineage, and counts                 | secondary |
| `api.galaxies`          | `/api/v1/galaxies`          | every named sonic galaxy + member count as JSON, plus `/api/v1/galaxies/{slug}` for one galaxy's findings (empty/404 behind the launch gate)     | secondary |
| `api.search`            | `/api/v1/search`            | candidates for submitting a track, from the catalogue and Deezer, with Spotify as the fallback                                                   | secondary |
| `api.search.archive`    | `/api/v1/search/archive`    | search the archive — a coordinate, an entity name, a bare word (FTS5), a natural-language query, or a sonic one ("sounds like …")                | primary   |
| `api.submissions`       | `/api/v1/submissions`       | submit a track for review (POST)                                                                                                                 | secondary |
| `api.newsletter`        | `/api/v1/newsletter`        | subscribe to the newsletter (POST); the editions archive                                                                                         | secondary |
| `api.stories`           | `/api/v1/stories`           | the Stories payload as JSON                                                                                                                      | tertiary  |
| `api.radio.now-playing` | `/api/v1/radio/now-playing` | the radio shared-clock now-playing slot                                                                                                          | tertiary  |
| `api.health`            | `/api/v1/health`            | the canonical web health check: deployed sha plus a bounded primary database probe, 200 when the database is ok or degraded, 503 when it is down | tertiary  |

### Feeds — subscribable syndication documents

| Surface                 | Route                     | Format                  | Exposes                                                                             | Weight    |
| ----------------------- | ------------------------- | ----------------------- | ----------------------------------------------------------------------------------- | --------- |
| `feed.rss`              | `/rss.xml`                | `application/rss+xml`   | the 25 most recent findings and mixtapes                                            | primary   |
| `feed.atom`             | `/atom.xml`               | `application/atom+xml`  | the recent findings and mixtapes as an Atom feed                                    | secondary |
| `feed.json`             | `/feed.json`              | `application/feed+json` | the recent findings and mixtapes as a JSON Feed                                     | secondary |
| `feed.fresh.rss`        | `/fresh.xml`              | `application/rss+xml`   | the newest releases over a 30-day window (release-dated, not found-dated)           | secondary |
| `feed.fresh.json`       | `/fresh.json`             | `application/feed+json` | the newest releases over a 30-day window, as a JSON Feed                            | secondary |
| `feed.fresh.artist.rss` | `/artist/:slug/fresh.xml` | `application/rss+xml`   | one artist's newest releases over a 30-day window (release-dated, that artist only) | tertiary  |
| `feed.fresh.label.rss`  | `/label/:slug/fresh.xml`  | `application/rss+xml`   | one label's newest releases over a 30-day window (release-dated, that label only)   | tertiary  |
| `feed.podcast`          | `/podcast.xml`            | `application/rss+xml`   | the mixtapes as a podcast feed (episode audio on `found.fluncle.com`)               | secondary |
| `feed.calendar`         | `/calendar.ics`           | `text/calendar`         | planned events as an iCalendar feed (Twitch-linked VEVENTs)                         | tertiary  |

RSS finding items link to their permanent `/log` coordinate when one exists, with Spotify kept in the item body; a coordinate-less finding falls back to its Spotify URL. Cover art uses `media:content` because an RSS `enclosure` requires a byte length the archive does not hold for those images.

Fresh feeds use release dates, including the first day represented by a month- or year-precision date, and never describe an uncertified catalogue row as found. Only certified findings carry a `/log` coordinate and cover; uncertified rows link to Spotify when available and stay unlit. XML feed bodies escape dynamic values for the embedded HTML first, then escape that HTML for XML text. The podcast feed includes a mixtape only when its audio object answers HEAD with a positive byte length, so subscribers never receive a broken enclosure. The calendar folds iCalendar lines at 75 UTF-8 octets without splitting a multi-byte character and joins them with CRLF.

### Discovery — machine-/crawler-facing maps

| Surface                     | Route                                  | Format                     | Exposes                                                                                                                                                            | Weight    |
| --------------------------- | -------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `discovery.llms`            | `/llms.txt`                            | `text/markdown`            | the plain-language map of the Galaxy for LLMs                                                                                                                      | primary   |
| `discovery.sitemap`         | `/sitemap.xml`                         | `application/xml`          | the XML sitemap index of every public page                                                                                                                         | secondary |
| `discovery.sitemap-shard`   | `/sitemap/$shard`                      | `application/xml`          | one child sitemap, per entity type: the pages / findings / tracks / artists / labels / albums / galaxies / logbook / docs URLs, auto-paged                         | —         |
| `discovery.llms-full`       | `/llms-full.txt`                       | `text/markdown`            | the entire archive in one ingestible markdown document, every finding                                                                                              | secondary |
| `discovery.docs-markdown`   | `/docs.md/:slug`                       | `text/markdown`            | one developer-doc page as clean Markdown, at `/docs.md/<slug>`                                                                                                     | tertiary  |
| `discovery.openapi`         | `/api/v1/openapi.json`                 | `application/openapi+json` | the public API as an OpenAPI 3.1 document (admin paths excluded)                                                                                                   | secondary |
| `discovery.robots`          | `/robots.txt`                          | `text/plain`               | the crawl policy + Content-Signal (search/AI-input/AI-train all yes) + sitemap link                                                                                | tertiary  |
| `discovery.security-txt`    | `/.well-known/security.txt`            | `text/plain`               | the RFC 9116 security.txt — where to send a vulnerability report (carries an `Expires` a responder keeps in the future)                                            | tertiary  |
| `discovery.humans`          | `/humans.txt`                          | `text/plain`               | humans.txt — who made this, who is thanked, what it is built with (robots.txt's human counterpart)                                                                 | tertiary  |
| `discovery.mcp-server-card` | `/.well-known/mcp/server-card.json`    | `application/json`         | the SEP-2127 discovery card for the MCP endpoint                                                                                                                   | tertiary  |
| `discovery.api-catalog`     | `/.well-known/api-catalog`             | `application/linkset+json` | the RFC 9727 linkset pointing at the machine-readable surfaces                                                                                                     | tertiary  |
| `discovery.agent-card`      | `/.well-known/agent-card.json`         | `application/json`         | the A2A agent card — Fluncle's actionable public skills (search, list, read, submit, subscribe)                                                                    | tertiary  |
| `discovery.agent-skills`    | `/.well-known/agent-skills/index.json` | `application/json`         | the fluncle-api agent skill index (with the SKILL.md digest)                                                                                                       | tertiary  |
| `discovery.oembed`          | `/oembed`                              | `application/json+oembed`  | the oEmbed 1.0 provider — a pasted /log link unfurls as a rich finding card (frames `/embed/<logId>`), a /artist, /label, /album, or /mixtapes link as a link card | tertiary  |
| `discovery.cli-installer`   | `/cli/latest.sh`                       | `text/x-shellscript`       | the one-line CLI installer — picks the right `fluncle` binary for the machine off the latest GitHub release and drops it in place                                  | tertiary  |

`apps/web/public/llms.txt` is the body source imported by `handleAgentDiscovery`. Because Cloudflare serves static assets before Worker routes, `assets.run_worker_first` sends `/llms.txt` through that handler.

### MCP — the Model Context Protocol server

The unauthenticated `search_tracks` MCP tool spends the shared Spotify credential through the same per-IP rate limit as its HTTP counterpart. MCP resources and `get_track` use the same public-record shapers, which exclude private capture and enrichment fields.

The `/mcp` endpoint speaks the full protocol, not just tools: **tools** (verbs), **resources** (the archive as a readable corpus, one URI per coordinate), and **prompts** (Fluncle-voiced starting points). Streamable HTTP, no auth. Resources and prompts are server-MCP only — `navigator.modelContext` (the browser WebMCP surface, `lib/webmcp.ts`) has no resource/prompt primitive, so it mirrors the tool set alone (the browser read path is the `get_track` tool).

| Surface      | Route  | Exposes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Weight  |
| ------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `mcp.server` | `/mcp` | **tools**: `list_findings`, `list_tracks`, `list_fresh`, `get_track`, `get_random_track`, `get_status`, `search_archive`, `get_artist`, `get_label`, `build_set`, `list_similar_artists`, `list_album_catalogue`, `list_artist_catalogue`, `list_label_catalogue`, `list_artists`, `list_albums`, `list_labels`, `search_tracks`, `submit_track`, `subscribe_newsletter`. **resources**: each finding/mixtape at `fluncle://finding/<logId>` or `fluncle://mixtape/<logId>` (its public `/log` record). **prompts**: `recommend_finding`, `walk_recent_night`, `decode_coordinate` | primary |

### DNS — the delegated authoritative zone

| Surface    | Command                            | Exposes                                                                                                                                  | Weight   |
| ---------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `dns.zone` | `dig TXT 004.7.2I.dig.fluncle.com` | a finding's coordinate as a TXT record, plus the special labels `random` and `latest` (apps/dns; not recursive — out-of-zone is REFUSED) | tertiary |

### SSH — the rave terminal

| Surface    | Command                | Exposes                                                                                                                                                                                                                                                                    | Weight  |
| ---------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `ssh.rave` | `ssh rave.fluncle.com` | the rave terminal TUI (Latest findings, Fresh releases, Artist archive, Sonic galaxies, Mixtape archive, Random banger, Submit a track, Subscribe, Install CLI, System status, About, Quit), plus the deep-register one-shots `ssh rave.fluncle.com latest\|fresh\|random` | primary |

`ssh-menu.test.ts` requires every SSH-weighted surface to resolve to a terminal menu item, deep link, or About-screen link.

The SSH Log ID pre-filter in `apps/ssh/main.go` (`looksLikeLogID`) is deliberately looser than the canonical grammar in `packages/contracts/src/log-id.ts`, leaving the authoritative check to the server-side resolver; the Chrome extension keeps a byte-checked copy because its bundle ships without workspace dependencies. Update their shared test vectors when changing the coordinate shape.

### CLI — the `fluncle` thin client

| Surface              | Command                  | Exposes                                                                                                           | Weight    |
| -------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------- | --------- |
| `cli.recent`         | `fluncle recent`         | the latest bangers, newest first (alias `list`)                                                                   | primary   |
| `cli.fresh`          | `fluncle fresh`          | the newest drum & bass releases, newest out first (release-dated, not found-dated)                                | secondary |
| `cli.mixtapes`       | `fluncle mixtapes`       | Fluncle's own DJ mixtapes                                                                                         | secondary |
| `cli.artists`        | `fluncle artists`        | every artist Fluncle holds, A to Z (a bare `slug` looks one up)                                                   | secondary |
| `cli.albums`         | `fluncle albums`         | every album Fluncle holds, A to Z (a bare `slug` looks one up)                                                    | secondary |
| `cli.labels`         | `fluncle labels`         | every label Fluncle holds, A to Z (a bare `slug` looks one up)                                                    | secondary |
| `cli.galaxies`       | `fluncle galaxies`       | wander the sonic galaxies, the browse-by-feel lens (a bare `slug` opens one)                                      | secondary |
| `cli.search`         | `fluncle search`         | search the archive by coordinate, track, artist, label, or album (four-tier resolver)                             | secondary |
| `cli.open`           | `fluncle open`           | pick a track, open it in Spotify                                                                                  | secondary |
| `cli.random`         | `fluncle random`         | the archive throws a banger back                                                                                  | secondary |
| `cli.subscribe`      | `fluncle subscribe`      | subscribe to the Friday newsletter                                                                                | secondary |
| `cli.submit`         | `fluncle submit`         | send a track for review                                                                                           | secondary |
| `cli.login`          | `fluncle login`          | link this device to your Fluncle account, so your Galaxy progress syncs (the RFC 8628 flow via `/device`)         | secondary |
| `cli.me`             | `fluncle me`             | your account and Galaxy progress (sign in with `fluncle login`)                                                   | secondary |
| `cli.logout`         | `fluncle logout`         | unlink this device from your account                                                                              | tertiary  |
| `cli.tracks-get`     | `fluncle tracks get`     | look up one finding by id or Log ID                                                                               | tertiary  |
| `cli.tracks-similar` | `fluncle tracks similar` | the findings that sound nearest to one (the sonic neighbourhood, off the MuQ audio embedding), each with its note | tertiary  |
| `cli.about`          | `fluncle about`          | Fluncle, and where to find him                                                                                    | tertiary  |
| `cli.version`        | `fluncle version`        | print or check the version (`--check` hits the latest GitHub release)                                             | tertiary  |
| `cli.status`         | `fluncle status`         | how Fluncle's services are holding up (the `/status` board, in the terminal)                                      | tertiary  |
| `cli.admin`          | `fluncle admin`          | the hidden operator/agent groups, including the versioned `artifacts` bootstrap/change/checkpoint protocol        | hidden    |

### Browser extensions — vendor-store surfaces

Listings on a third-party store, not pages we host. Their uptime is the store's, so they carry no `/status` probe.

| Surface          | Store URL                                                           | Exposes                                                                                                                                                                  | Weight    |
| ---------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `extension.lens` | `chromewebstore.google.com/detail/efkkceaofendabikblfjhoepgejfpakk` | Fluncle Lens — the Chrome extension that finds `fluncle://` coordinates on any page and links each to its `/log/<coord>` finding (with a hover card from the public API) | secondary |

### Native apps — vendor-store surfaces

Same posture as the extensions: a listing on a third-party store, so no `/status` probe (the store's uptime is theirs, and a bare GET would bot-block into a false "down").

| Surface   | Store URL                         | Exposes                                                                                                                                                                                                                       | Weight    |
| --------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `app.ios` | `apps.apple.com/app/id6790080540` | Fluncle for iOS (`apps/mobile`) — the archive as a native app: the Feed, the Archive, the Decks, the Radio, and the Mixtapes, each finding opening its own `/log` screen, plus a submit door and push when a new banger lands | secondary |

### Crons — the on-box Hermes scheduled jobs

Checked by their last-run freshness (not an HTTP hit), so they carry a `cronName` + cadence instead of a URL probe.

| Surface                       | Cron job                         | Cadence             | Exposes                                                                                                                                                                                                                                                                                                 | Weight    |
| ----------------------------- | -------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `cron.newsletter`             | `fluncle-newsletter`             | Fri 15:00 Amsterdam | draft + persist the weekly edition, then offer the operator the send command on Discord (one `claude -p` authoring call; send is operator-gated)                                                                                                                                                        | secondary |
| `cron.follow-digest`          | `fluncle-follow-digest`          | Fri 17:00 Amsterdam | send new releases from followed artists and labels by email (`--no-agent`, Worker-owned send cap and kill switch)                                                                                                                                                                                       | secondary |
| `cron.enrich`                 | `fluncle-enrich`                 | every 5m            | BPM / key / spectral analysis on the box, write-back (`--no-agent`, on-box DSP, zero LLM tokens)                                                                                                                                                                                                        | hidden    |
| `cron.cluster`                | `fluncle-cluster`                | nightly 03:20 Amst. | assign each finding to its nearest sonic galaxy (assignment-only k-means over the MuQ space; a full fit is an operator act), retire empties, consume a split request (`--no-agent`, zero LLM tokens)                                                                                                    | hidden    |
| `cron.context-note`           | `fluncle-context-note`           | every 5m            | Firecrawl facts → distilled `context_note` + a Texture line (Worker-side OpenRouter, zero on-box tokens)                                                                                                                                                                                                | hidden    |
| `cron.note`                   | `fluncle-note`                   | every 10m           | auto-author the editorial `/log` note, fill-empty-only (hybrid: one `claude -p` call; never clobbers an operator note)                                                                                                                                                                                  | hidden    |
| `cron.artist-bio`             | `fluncle-artist-bio`             | every 30m           | auto-author the `/artist/<slug>` voiced bio off best-effort Firecrawl facts + identity, fill-empty-only (hybrid: one `claude -p` call; box activation operator-gated)                                                                                                                                   | hidden    |
| `cron.label-bio`              | `fluncle-label-bio`              | every 30m           | auto-author the `/label/<slug>` voiced bio off best-effort Firecrawl facts + identity, fill-empty-only (hybrid: one `claude -p` call; box activation operator-gated)                                                                                                                                    | hidden    |
| `cron.label-triage`           | `fluncle-label-triage`           | daily 06:40 Amst.   | read the undecided crawl-seed pile and, once a round is due, research it into proposals (one `claude -p` per batch, recorded via `record_label_triage`); it cannot rule (box activation operator-gated)                                                                                                 | hidden    |
| `cron.label-outliers`         | `fluncle-label-outliers`         | 05:30 Amsterdam     | score every album and label-less single against the rest of its own label from keyset pages of `list_label_outlier_inputs`, and replace the `/admin/label-outliers` review list (`--no-agent`, zero LLM tokens, Discord only when something new lands)                                                  | hidden    |
| `cron.album-bio`              | `fluncle-album-bio`              | every 30m           | auto-author the `/album/<slug>` voiced bio off Worker-assembled grounding (Firecrawl facts + the album's finding titles), fill-empty-only (hybrid: one `claude -p` call)                                                                                                                                | hidden    |
| `cron.triage`                 | `fluncle-triage`                 | every 15m           | pre-chew a pending crew submission → an advisory verdict on the `/admin` attention queue, fill-first (hybrid: one `claude -p` call; approve/reject stays operator tier)                                                                                                                                 | hidden    |
| `cron.logbook`                | `fluncle-logbook`                | 00:40 Amsterdam     | author the previous day's Logbook travelogue entry, fill-empty-only (hybrid: one `claude -p` call; self-healing gap window backfills history)                                                                                                                                                           | hidden    |
| `cron.observation`            | `fluncle-observation`            | every 60m           | author the recovered-audio script → Worker Cartesia render (hybrid: one `claude -p` call, Worker voice-gates + renders)                                                                                                                                                                                 | hidden    |
| `cron.backfill`               | `fluncle-backfill`               | every 30m           | Discogs id + Last.fm love + Apple + Beatport + record catalogue-number repair (`--no-agent`, Worker HTTP, zero LLM tokens)                                                                                                                                                                              | hidden    |
| `cron.social-capture`         | `fluncle-social-capture`         | every 10m           | capture the YouTube/TikTok post URLs Postiz withholds on create → write back (`--no-agent`, Worker HTTP)                                                                                                                                                                                                | hidden    |
| `cron.live`                   | `fluncle-live`                   | every 1m            | poll Twitch for the live set → POST the live state that lights the cross-surface callout (`--no-agent`, zero LLM tokens; auto-clear is read-side)                                                                                                                                                       | hidden    |
| `cron.render`                 | `fluncle-render`                 | every 60m           | wake the render box → render + ship one finding's video → park (a conductor; never posts to social)                                                                                                                                                                                                     | hidden    |
| `cron.publish-advance`        | `fluncle-publish-advance`        | every 30m           | advance one freshly-rendered finding into the publish push — YouTube Short + TikTok inbox draft (`--no-agent`, Worker HTTP; default-deny kill switch)                                                                                                                                                   | hidden    |
| `cron.studio-clip`            | `fluncle-studio-clip`            | every 15m           | cut each pending operator-framed 9:16 clip out of its set video → ship to R2 (`--no-agent`, ffmpeg)                                                                                                                                                                                                     | hidden    |
| `cron.capture`                | `fluncle-capture`                | every 5m            | capture each finding's full song once → private R2 (the metered side-channel; the capture budget gates the catalogue rows)                                                                                                                                                                              | hidden    |
| `cron.verify-captures`        | `fluncle-verify-captures`        | every 30m           | fingerprint-check each captured song against its ISRC-resolved official preview → the wrong-audio verdict (`--no-agent`, box measures / Worker routes, zero LLM tokens); the HISTORIC half of the capture-verification gate                                                                             | hidden    |
| `cron.embed`                  | `fluncle-embed`                  | every 5m            | MuQ-large audio embedding (1024-d) for sonic similarity + clusters (`--no-agent`, on-box torch)                                                                                                                                                                                                         | hidden    |
| `cron.crawl`                  | `fluncle-crawl`                  | every 10m           | walk the MusicBrainz release graph outward from the operator's enabled seed labels → uncertified catalogue rows (`--no-agent`)                                                                                                                                                                          | hidden    |
| `cron.rank`                   | `fluncle-rank`                   | every 30m           | score each stale catalogue track against every embedded finding → its nearest finding + capture priority (`--no-agent`)                                                                                                                                                                                 | hidden    |
| `cron.projection-maintenance` | `fluncle-projection-maintenance` | every 5m            | read projection status once, then drain bounded repair debt across the track and crawl due-work queues, public aggregates, and artist qualification, oldest debt first (`--no-agent`, Worker SQL, adaptive repair steps under a wall budget per family; rebuild, audit, and cutover stay operator-only) | hidden    |
| `cron.anchor`                 | `fluncle-anchor`                 | hourly              | fill each un-anchored catalogue row's Spotify anchor via an Apify actor → `anchor_track` (Worker verifies; the official Spotify app is left for user-facing paths; box activation operator-gated)                                                                                                       | hidden    |
| `cron.isrc-recovery`          | `fluncle-isrc-recovery`          | every 10m           | recover missing catalogue ISRCs through tokenless Deezer search → feed the exact-ISRC anchor queue (`resolve_anchor` with `spotifySearch: false`; never `anchor_track`, zero Apify)                                                                                                                     | hidden    |
| `cron.device-mirror`          | `fluncle-device-mirror`          | hourly              | **dormant** (parked by its `DORMANT` marker; revival in its timer README) — mirror the anchored public-catalogue cut into the shared read-only device replica — diff-based, in-place upserts/deletes so the libSQL replication log survives (`--no-agent`)                                              | hidden    |
| `cron.frontier-refresh`       | `fluncle-frontier-refresh`       | every 15m           | re-mirror each crew member's public Fluncle's Frontier playlist from their current recommendations — a paced, resumable drain against the shared Spotify budget (`--no-agent`, default-deny kill switch)                                                                                                | hidden    |
| `cron.artist-sweep`           | `fluncle-artist-sweep`           | every 60m           | resolve each artist's social identity: MB url-rel walk + Firecrawl gap-fill (`--no-agent`, Worker-side)                                                                                                                                                                                                 | hidden    |
| `cron.label-images`           | `fluncle-label-images`           | every 60m           | resolve each pending label's own logo (Discogs → Wikidata → cover floor) → its own R2 image (`--no-agent`, Worker-side)                                                                                                                                                                                 | hidden    |
| `cron.cover-masters`          | `fluncle-cover-masters`          | every 60m           | resolve each pending album/artist its own ≤1200² cover master (best source wins) → its own R2 image (`--no-agent`, Worker-side)                                                                                                                                                                         | hidden    |
| `cron.recording-mbids`        | `fluncle-recording-mbids`        | every 60m           | fill each track's canonical MusicBrainz recording MBID — a free SQL strip of crawler-born PKs, then an ISRC resolve of the Spotify-born tail (`--no-agent`, Worker-paced, zero LLM tokens)                                                                                                              | hidden    |
| `cron.artist-edges`           | `fluncle-artist-edges`           | every 60m           | fold each edge-less track's `artists_json` names onto existing artist identities → `track_artists` edges; mints nothing, fails closed on an ambiguous fold (`--no-agent`, no vendor call)                                                                                                               | hidden    |
| `cron.artist-credits`         | `fluncle-artist-credits`         | every 5m            | mint identity-true artists from MusicBrainz credits for the zero-matched residual `cron.artist-edges` leaves → `track_artists` edges (`--no-agent`, Worker-paced, zero LLM tokens)                                                                                                                      | hidden    |
| `cron.label-lineage`          | `fluncle-label-lineage`          | every 60m           | resolve each label's founding date + place + parent imprint from MusicBrainz → the `labels` row (`--no-agent`, Worker-paced; matches an existing parent, never mints one)                                                                                                                               | hidden    |
| `cron.audit`                  | `fluncle-audit`                  | nightly 01:00 Amst. | the nightly codebase audit — one domain/night on an 8-domain rotation; opens a PR the reviewer merges (`claude -p`, subscription auth)                                                                                                                                                                  | secondary |
| `cron.audit-review`           | `fluncle-audit-review`           | daily 05:00 Amst.   | the reviewer for the nightly audit PR — fix-small-and-merge on green CI, else comment + hold (`claude -p`)                                                                                                                                                                                              | secondary |
| `cron.healthcheck`            | `fluncle-healthcheck`            | every 10m           | probe each service → Discord-ping on a status flip → POST the `/status` snapshot (a rave-02 host systemd timer, not a gateway cron)                                                                                                                                                                     | hidden    |
| `cron.pipeline-watch`         | `fluncle-pipeline-watch`         | every 15m           | compare pipeline output with measured ready work and alert the operator when a stage stalls; self-report its own last run                                                                                                                                                                               | hidden    |
| `cron.backup`                 | `fluncle-backup`                 | daily 03:00 Amst.   | dump the prod DB → gzip → a PRIVATE R2 bucket (owned off-site backup) + prune to 30 daily / 12 monthly (`--no-agent`, zero tokens)                                                                                                                                                                      | secondary |
| `cron.reach`                  | `fluncle-reach`                  | daily 04:00 Amst.   | snapshot Fluncle's follower / subscriber / play / star counts across every platform → one append-only row per (platform, metric) behind the public /reach page (`--no-agent`, Worker HTTP, zero LLM tokens)                                                                                             | secondary |
| `cron.demand`                 | `fluncle-demand`                 | daily 04:40 Amst.   | read the trailing-30-day Simple Analytics pageviews for `/artist` + `/label` → rewrite the two derived reorder columns so crawl + capture lean toward what visitors looked at; rank order only, never the veto (`--no-agent`, zero LLM tokens)                                                          | hidden    |
| `cron.funnel-snapshot`        | `fluncle-funnel-snapshot`        | 23:45 UTC           | upsert one row per UTC day of the catalogue funnel's stage totals + queue depths + frontier counts behind `/admin/funnel` (`--no-agent`, Worker SQL, zero LLM tokens)                                                                                                                                   | hidden    |
| `cron.turso-usage`            | `fluncle-turso-usage`            | every 6h            | **operator-only** (never on the public `/status`) — read the Turso Platform API's current-cycle usage, price it against the plan, project the reset, and store it in the telemetry database for the `/admin/costs` Turso panel; Discord once per alert level per cycle (`--no-agent`, zero LLM tokens)  | —         |
| `cron.indexnow`               | `fluncle-indexnow`               | daily 06:00 Amst.   | **operator-only** — observe material sitemap page versions, then post paced batches of 1,000 due catalogue and finding URLs from the box, up to 2,000 per daily run; unaccepted versions stay due and partial rate limits resume on later runs (`--no-agent`, zero LLM tokens)                          | —         |
| `cron.social-metrics`         | `fluncle-social-metrics`         | 22:15 UTC           | append each published post's Postiz reach (views / likes / comments) into the append-only ledger, one row per post per UTC day (`--no-agent`, Worker HTTP, zero LLM tokens)                                                                                                                             | hidden    |
| `cron.reconcile-hub-counts`   | `fluncle-reconcile-hub-counts`   | daily 04:10 Amst.   | re-derive `renderable_track_count` / `certified_finding_count` for every label/album/artist and correct only the rows that drifted — the self-healing backstop under the delta-maintained hub counts (`--no-agent`, Worker SQL, zero LLM tokens)                                                        | hidden    |
| `cron.sentry-triage`          | `fluncle-sentry-triage`          | nightly 03:30 Amst. | read the day's unresolved Sentry errors → open a fix PR per straightforward one, file the rest to `docs/sentry-backlog.md` (`claude -p`, subscription auth; its own cron, not the audit rotation)                                                                                                       | secondary |

## 3. The per-context weight matrix

Weight is **per display context**, not global. A surface can be loud in one place and quiet (or absent) in another: the Galaxy game leads the web homepage but sits mid-menu in the SSH terminal; a CLI verb has no web presence at all. So `weight` is a sparse matrix — `weights: Partial<Record<SurfaceContext, SurfaceWeight>>` — keyed by the surface that does the displaying.

A **display context** is one of the surfaces that itself acts as a menu / nav / entry point ranking _other_ surfaces:

- **`web`** — the `www.fluncle.com` homepage nav + dev-row (the browser front door). Ranks the human-web surfaces a visitor browses to.
- **`ssh`** — the rave terminal menu (`ssh rave.fluncle.com`, the keyboard front door). Ranks what the TUI offers and its deep-link one-shots.
- **`cli`** — the `fluncle` CLI's own command surface (`fluncle --help` / the about screen). Ranks the CLI verbs against each other.
- **`status`** — the `/status` health dashboard + the MCP `get_status` summary. Ranks the probed services by how prominently they head the board.

The weight ladder within a context is unchanged — **`primary`** (the loud front doors that lead that context), **`secondary`** (real, advertised, not headline), **`tertiary`** (low-level / infrastructure), **`hidden`** (registered but deliberately not advertised there, operator/agent-only). A **blank cell means the surface is not displayed in that context** (an absent key in the matrix).

`surfacesForContext(ctx)` returns the surfaces a context displays, sorted loudest-first; `surfacesByWeight(ctx, weight)` returns one tier within a context.

| Surface                       | `web`     | `ssh`     | `cli`     | `status`  |
| ----------------------------- | --------- | --------- | --------- | --------- |
| `web.home`                    | primary   |           |           |           |
| `web.findings`                | primary   |           |           |           |
| `web.log`                     | primary   | secondary |           |           |
| `web.logbook`                 | primary   |           |           |           |
| `web.mixtapes`                | primary   | secondary |           |           |
| `web.galaxy`                  | primary   | secondary |           |           |
| `web.about`                   | secondary | tertiary  |           |           |
| `web.newsletter`              | secondary |           |           |           |
| `web.docs`                    | secondary |           |           |           |
| `web.status`                  | secondary |           |           | primary   |
| `web.reach`                   | secondary |           |           | secondary |
| `web.radio`                   | secondary |           |           |           |
| `web.artist`                  | secondary | secondary |           |           |
| `web.labels`                  | secondary |           |           |           |
| `web.albums`                  | secondary |           |           |           |
| `web.fresh`                   | secondary |           |           |           |
| `web.tracks`                  | secondary |           |           |           |
| `web.search`                  | primary   |           |           |           |
| `web.galaxies`                | secondary | secondary |           |           |
| `web.account`                 | secondary |           |           |           |
| `web.identity`                | tertiary  |           |           |           |
| `web.pipeline`                | tertiary  |           |           |           |
| `web.privacy`                 | tertiary  |           |           |           |
| `web.terms`                   | tertiary  |           |           |           |
| `subdomain.galaxy`            | primary   | secondary |           |           |
| `subdomain.radio`             | secondary |           |           |           |
| `subdomain.found`             | tertiary  |           |           | tertiary  |
| `subdomain.dig`               | tertiary  |           |           |           |
| `subdomain.status`            | tertiary  |           |           | tertiary  |
| `subdomain.onion`             | tertiary  |           |           | tertiary  |
| `api.findings`                | primary   |           |           | secondary |
| `api.tracks`                  | primary   |           |           | secondary |
| `api.track`                   | secondary |           |           |           |
| `api.tracks.random`           | secondary |           |           |           |
| `api.fresh`                   | secondary |           |           |           |
| `api.mixtapes`                | secondary |           |           |           |
| `api.albums`                  | secondary |           |           |           |
| `api.artists`                 | secondary |           |           |           |
| `api.labels`                  | secondary |           |           |           |
| `api.galaxies`                | secondary |           |           |           |
| `api.search`                  | secondary |           |           |           |
| `api.search.archive`          | primary   |           |           |           |
| `api.submissions`             | secondary |           |           |           |
| `api.newsletter`              | secondary |           |           |           |
| `api.stories`                 | tertiary  |           |           |           |
| `api.radio.now-playing`       | tertiary  |           |           |           |
| `api.health`                  | tertiary  |           |           | tertiary  |
| `feed.rss`                    | primary   |           |           |           |
| `feed.atom`                   | secondary |           |           |           |
| `feed.json`                   | secondary |           |           |           |
| `feed.fresh.rss`              | secondary |           |           |           |
| `feed.fresh.json`             | secondary |           |           |           |
| `feed.fresh.artist.rss`       | tertiary  |           |           |           |
| `feed.fresh.label.rss`        | tertiary  |           |           |           |
| `feed.podcast`                | secondary |           |           |           |
| `feed.calendar`               | tertiary  |           |           |           |
| `discovery.llms`              | primary   |           |           |           |
| `discovery.sitemap`           | secondary |           |           |           |
| `discovery.sitemap-shard`     |           |           |           |           |
| `discovery.llms-full`         | secondary |           |           |           |
| `discovery.openapi`           | secondary |           |           |           |
| `discovery.robots`            | tertiary  |           |           |           |
| `discovery.security-txt`      | tertiary  |           |           |           |
| `discovery.humans`            | tertiary  |           |           |           |
| `discovery.mcp-server-card`   | tertiary  |           |           |           |
| `discovery.api-catalog`       | tertiary  |           |           |           |
| `discovery.agent-card`        | tertiary  |           |           |           |
| `discovery.agent-skills`      | tertiary  |           |           |           |
| `discovery.oembed`            | tertiary  |           |           |           |
| `discovery.docs-markdown`     | tertiary  |           |           |           |
| `discovery.cli-installer`     | tertiary  |           |           |           |
| `mcp.server`                  | primary   |           |           |           |
| `dns.zone`                    | tertiary  |           |           | tertiary  |
| `ssh.rave`                    | primary   | primary   |           | secondary |
| `cli.recent`                  | tertiary  |           | primary   |           |
| `cli.fresh`                   | tertiary  |           | secondary |           |
| `cli.mixtapes`                |           |           | secondary |           |
| `cli.artists`                 |           |           | secondary |           |
| `cli.albums`                  |           |           | secondary |           |
| `cli.labels`                  |           |           | secondary |           |
| `cli.galaxies`                |           |           | secondary |           |
| `cli.search`                  |           |           | secondary |           |
| `cli.open`                    |           |           | secondary |           |
| `cli.random`                  |           |           | secondary |           |
| `cli.subscribe`               |           |           | secondary |           |
| `cli.submit`                  |           |           | secondary |           |
| `cli.login`                   |           |           | secondary |           |
| `cli.me`                      |           |           | secondary |           |
| `cli.logout`                  |           |           | tertiary  |           |
| `cli.tracks-get`              |           |           | tertiary  |           |
| `cli.tracks-similar`          |           |           | tertiary  |           |
| `cli.about`                   |           |           | tertiary  |           |
| `cli.version`                 |           |           | tertiary  |           |
| `cli.status`                  |           |           | tertiary  |           |
| `cli.admin`                   |           |           | hidden    |           |
| `extension.lens`              | secondary |           |           |           |
| `app.ios`                     | secondary |           |           |           |
| `cron.newsletter`             |           |           |           | secondary |
| `cron.follow-digest`          |           |           |           | secondary |
| `cron.enrich`                 |           |           |           | hidden    |
| `cron.cluster`                |           |           |           | hidden    |
| `cron.context-note`           |           |           |           | hidden    |
| `cron.note`                   |           |           |           | hidden    |
| `cron.artist-bio`             |           |           |           | hidden    |
| `cron.label-bio`              |           |           |           | hidden    |
| `cron.label-triage`           |           |           |           | hidden    |
| `cron.label-outliers`         |           |           |           | hidden    |
| `cron.album-bio`              |           |           |           | hidden    |
| `cron.triage`                 |           |           |           | hidden    |
| `cron.logbook`                |           |           |           | hidden    |
| `cron.observation`            |           |           |           | hidden    |
| `cron.backfill`               |           |           |           | hidden    |
| `cron.social-capture`         |           |           |           | hidden    |
| `cron.live`                   |           |           |           | hidden    |
| `cron.render`                 |           |           |           | hidden    |
| `cron.publish-advance`        |           |           |           | hidden    |
| `cron.studio-clip`            |           |           |           | hidden    |
| `cron.capture`                |           |           |           | hidden    |
| `cron.verify-captures`        |           |           |           | hidden    |
| `cron.embed`                  |           |           |           | hidden    |
| `cron.crawl`                  |           |           |           | hidden    |
| `cron.rank`                   |           |           |           | hidden    |
| `cron.projection-maintenance` |           |           |           | hidden    |
| `cron.anchor`                 |           |           |           | hidden    |
| `cron.isrc-recovery`          |           |           |           | hidden    |
| `cron.device-mirror`          |           |           |           | hidden    |
| `cron.frontier-refresh`       |           |           |           | hidden    |
| `cron.artist-sweep`           |           |           |           | hidden    |
| `cron.label-images`           |           |           |           | hidden    |
| `cron.cover-masters`          |           |           |           | hidden    |
| `cron.recording-mbids`        |           |           |           | hidden    |
| `cron.artist-edges`           |           |           |           | hidden    |
| `cron.artist-credits`         |           |           |           | hidden    |
| `cron.label-lineage`          |           |           |           | hidden    |
| `cron.audit`                  |           |           |           | secondary |
| `cron.audit-review`           |           |           |           | secondary |
| `cron.healthcheck`            |           |           |           | hidden    |
| `cron.pipeline-watch`         |           |           |           | hidden    |
| `cron.backup`                 |           |           |           | secondary |
| `cron.reach`                  |           |           |           | secondary |
| `cron.demand`                 |           |           |           | hidden    |
| `cron.funnel-snapshot`        |           |           |           | hidden    |
| `cron.turso-usage`            |           |           |           | —         |
| `cron.indexnow`               |           |           |           | —         |
| `cron.social-metrics`         |           |           |           | hidden    |
| `cron.reconcile-hub-counts`   |           |           |           | hidden    |
| `cron.sentry-triage`          |           |           |           | secondary |

A surface is operator/agent-only where its only display weight is `hidden` (`cli.admin` in `cli`; most crons in `status` — the newsletter, the follow digest, the backup, the reach snapshot, the audit pair, and the Sentry triage rank `secondary` there) — registered (and probeable) without being advertised.

## 3.5. Pre-staging a surface — the `pending` (dark) gate

`hidden` and `pending` are different shapes of "not loud." A `hidden` weight is a **live** surface that one context deliberately doesn't headline (it still probes, still serves, still answers). A surface marked **`pending: true`** is **not live at all yet**: registered (so it is reviewed and one field-flip away) but **DARK everywhere** — `liveSurfaces()` drops it, so every selector (`surfacesForContext`, `surfacesByWeight`, `surfacesByKind`, `statusProbes`, `cronSurfaces`) and every raw-catalog consumer that reads `liveSurfaces()` (the MCP `get_status` labels, the CLI status labels) skips it. It carries no `/status` probe and no service label, and it stays out of the §2/§3 tables (the parity test skips a `pending` surface) and off the hand-wired menus and crawler maps until it goes live.

Three surfaces sit `pending` today: **`web.mix`** stays dark until the archive's own depth measurement opens the mixability engine to the world; **`web.chat`** and **`web.recommendations`** serve verified crew cohorts while their rollouts run and stay out of public navigation until they open to everyone. Adding the §2/§3 rows is part of each flip, never before it.

The `/mix` gate measures chain depth from the archive's key histogram rather than a raw finding count. The scoring weights express a product choice: harmonic compatibility and phrase, tempo, and energy fit establish a playable shortlist, then sonic taste orders that shortlist. Missing terms never count as zero; the scorer requires enough present evidence to justify a pair, and an out-of-band stored BPM is surfaced as a data problem rather than silently folded again.

Use `pending: true` for a surface awaiting external approval. On approval, remove `pending`, set the final address, and add the §2 and §3 inventory rows in the same change.

**`operatorOnly` keeps a LIVE surface off the public status board.** A surface with an `operatorOnly` reason (one sentence, why the public should not see it) stays in `liveSurfaces()` and `cronSurfaces()`, so the healthcheck prober still probes it, the run ledger still expects it, and its box-side Discord alerts still fire; only the public reads drop it. `publicStatusCronSurfaces()` builds the `/status` cron rows, and `getServiceStatuses`, `getRecentStatusEvents`, and `getServiceCheckSamples` filter it out, which also keeps it out of `/api/v1/status` and the MCP `get_status`. It carries no `title` or `statusDescription` (the registry test refuses them), and no `status` weight. `cron.turso-usage` keeps the database bill on `/admin/costs`; `cron.indexnow` keeps search-engine notification in the run ledger.

**`dormant` is the other dark shape: a surface that was live and is parked.** A surface with a `dormant` reason (one sentence, why it is parked) keeps its code, its units, and its §2/§3 rows (the §2 row marked **dormant**), but `liveSurfaces()` drops it, so it leaves `/status`, the healthcheck's expected crons, and the run-ledger missing-writer roster (`runLedgerWriters()`), and `getServiceStatuses` drops its last stored row instead of letting it go stale. A dormant cron's timer directory carries a `DORMANT` file: `install-host-timers.sh` installs its units but never enables its timer (a full install or a unit refresh disables it and verifies it stays off), pin-watch parks it before a rebuild and never restarts it, and `cron-roster.test.ts` fails unless the marker, the registry's `dormant` field, and the healthcheck prober agree. Reviving one means deleting the marker and the field and restoring the prober entry; the owning README lists the exact steps.

## 4. Adding a surface — the checklist

When Fluncle gains a new reachable surface, the registry entry comes first and the `/status` fan-out follows from it; the menus, the crawler maps, and this doc are hand-wired (see §1):

1. **Add the registry entry.** Append one `Surface` to `SURFACES` in `packages/registry/src/index.ts`: a unique `name`, its `kind`, its per-context `weights` matrix (a weight for each context that displays it — see §3; omit a context to leave it absent there), its address (`url` / `route` / `subdomain` / `command`), `exposedContent`, and — where they apply — `apiFormat`, a `probeConfig`, `title` + `statusDescription` (REQUIRED for a status-visible surface, see step 2), a `discoveryUrl`, and `operatorNotes`. Name it per the cross-surface `verb_noun` convention ([docs/naming-conventions.md](./naming-conventions.md)) so one operation reads the same across CLI / API / MCP / SSH.
2. **A cron lights up `/status`; an HTTP probe does not.** A `cron` surface gets its board row from the registry: the status server read (`getStatusCronConfig()` in `apps/web/src/lib/server/status.ts`, over the registry's `publicStatusCronSurfaces()`) derives each public cron's order, title, description, cadence, and schedule and sends that compact configuration through the route loader, so the registry remains the single source of truth without joining the client entry bundle. A **status-visible cron MUST carry `title` and `statusDescription`** (the human display name + a quiet, public-safe one-line subtitle); the registry test **build-fails** any cron that omits either display field. Its freshness comes from the on-box `fluncle-healthcheck` prober, a hand-kept mirror of `cronSurfaces()` held in step by `apps/web/src/lib/server/hermes-healthcheck-coverage.test.ts`, so a new cron also needs its row there. An HTTP `probeConfig` puts **no** row on `/status`: `statusProbes()` feeds the post-deploy probe (`apps/web/scripts/post-deploy-probe.ts`), which GET-probes each one after a deploy. The board's non-cron rows are a fixed set of infra services posted from outside the registry (most probed by `fluncle-healthcheck.ts` itself: web, db, r2, sonar, dns, ssh, disk, the render box, Hermes) under short infra aliases that are not registry names, so their labels live in `status.tsx`'s `INFRA_SERVICE_LABELS`/`INFRA_SERVICE_SUBTITLES` and `SERVICE_ORDER`, guarded by the `apps/web` coverage test; a new board row of that kind is a probe that posts it plus those labels.
3. **You rank it for each menu — then wire the menu.** Give it a weight in the contexts that should show it. All four are declarations: `weights.status` states its health-board prominence, but the board renders every public cron in catalog order and never reads the weight (step 2). The other three each need their own edit: `weights.web` states its homepage prominence and the nav model (`apps/web/src/lib/nav-model.ts`) carries the actual entry; `weights.ssh` states its terminal prominence and `menuItems()` in `apps/ssh/main.go` carries the actual menu row (plus a deep-link if it gets one); `weights.cli` states its help prominence and `apps/cli/src/cli.ts` carries the actual command. `surfacesForContext(ctx)` returns that context's surfaces loudest-first and is the shape those consumers should eventually read.
4. **You add it to `llms.txt` and the sitemap.** A public web route / feed / discovery map belongs in the crawler- and LLM-facing maps so agents and search engines find it — both hand-written today: `apps/web/public/llms.txt` is served byte-for-byte, while `lib/server/agent-discovery.ts` writes the markdown home and `llms-full.txt`, so a surface that belongs on those too is a second edit there; the sitemap's static pages are listed in the `pages` case of `kindEntries` (`apps/web/src/lib/sitemap.ts`), and its per-entity rows come from `lib/server/sitemap-data.ts` (a hub is enumerated in code, so a new hub is a code edit).
5. **You add it to this doc.** Add the row to the matching kind table in §2 (its home-context weight) and to the per-context matrix in §3. The registry is the source of truth; this doc tracks it, and the parity test build-fails until the row exists.

Developer-doc sitemap dates live beside their paths in `apps/web/src/lib/docs-pages.ts`. Editing a page under `apps/web/content/docs/` requires updating its `lastmod` to the content change date; a build date is not a page change. Galaxy sitemap dates combine the map row's material-change timestamp with its member findings' latest visible change. Identical centroid/name/slug updates and split-request bookkeeping preserve the map timestamp. Member dates use observed log versions when available, with the legacy update date as the fallback, so publish bookkeeping does not refresh observed galaxy members.

If a surface is operator/agent-only, give it only a `hidden` weight in the relevant context (e.g. `weights: { cli: "hidden" }`) so it stays registered (and probeable) without being advertised. If a surface exists but is **gated behind an external approval** (a store review, a DNS cutover), add it now with `pending: true` so it is reviewed but dark, then flip the flag the day it goes live (see §3.5) — fill in its real `weights`/`probeConfig`/§2-§3 rows in the same flip. If it's a non-CRUD action or a new command, run it past the naming convention's "how to name a new feature" checklist before you pick the `name`.
