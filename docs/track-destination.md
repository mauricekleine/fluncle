# The archive track destination

Fluncle holds far more recordings than he has ever certified. A certified one is a **finding** and lives at `/log/<coordinate>`. Everything else — the rows the [catalogue crawler](./catalogue-crawler.md) puts in `tracks` — had no destination at all: it rendered as a quiet line on an [entity page](./album-entity.md) whose only way out was a streaming service. `/track/<trackId>` is that destination.

## The certified rail did not move

Read this first, because everything below is built on it.

- A `tracks` row with no `findings` row is **not** a finding, has **no coordinate**, and **never gets a `/log` URL**. That rail is absolute and is unchanged.
- `/log/<coordinate>` keeps its URL, its identifier and its response, byte for byte. A `/track/<trackId>` that resolves to a certified row is a **permanent 301 to `/log/<coordinate>`** — this route never mints a second URL for a finding.
- The `findings` sitemap child is still bounded by the archive Fluncle has certified. A 30,000-row crawl adds exactly zero `/log` entries. What it adds now is entity pages (as before) **and** track destinations (the new `tracks` child), never a coordinate.

What changed is one sentence in [album-entity.md](./album-entity.md): a crawled track used to earn nothing at all. It now earns a page — with no name, no noun, and no coordinate on it.

## The identifier

**The address is `tracks.track_id`, the row's own primary key.** The full argument is in the header of [`apps/web/src/lib/track-page.ts`](../apps/web/src/lib/track-page.ts); the four properties that decided it:

1. **Permanence under correction.** Every other candidate on the row is metadata, and metadata gets fixed. `track_id` is assigned once at insert and never rewritten: the crawler's `mb_<recording-mbid>` and legacy Spotify-sourced `sp_<spotify-track-id>` are deterministic functions of an identity that already existed, so re-crawling the same recording collides on the primary key and writes nothing.
2. **It exists for every row.** `tracks.isrc` is the better recording anchor and it is what the archive reconciles on, but it is nullable — `isrc_attempted_at` exists precisely because "we looked and there is none" is a real answer. An ISRC-keyed URL needs a second scheme for every row without one.
3. **A late ISRC changes nothing.** Under an ISRC-keyed URL, the day a backfill fills that column the page's address moves — a redirect owed forever, on a column four fill paths write to. Under the primary key a late ISRC is one more fact the page prints.
4. **One recording, one page.** An ISRC is not unique per _row_: the same recording reaches the catalogue under several barcodes. An ISRC-keyed URL would have to choose one of those rows and would choose a different one as the crawl grows. The archive already answers that ambiguity with `duplicate_of_track_id`, and the destination follows the stamp with a 301 to the principal — **in one hop**. That column is written only when a catalogue row's ISRC matches a _finding's_, so the principal is nearly always certified and a `/track/<principal>` bounce would only 301 again to `/log`; the principal's coordinate is read in the same select so the twin lands on the real page directly. The `/track` arm survives for the case the column's rule does not cover, a principal carrying no coordinate.

The address is guessable only in the sense any primary key is — a stable opaque token, not a counter — and nothing behind it is private: every field the page prints is already public through `/api/v1`, the feeds, and the entity pages.

## The identity answer

The `get_track` identity projection resolves track IDs, Log IDs, ISRCs, and MusicBrainz recording IDs to arrays of recordings. ISRCs and recording IDs can name several archive rows, so the answer preserves every match and marks its relation as canonical, duplicate, or ambiguous; it never picks an unstamped winner. Each platform state and timestamp is backed by a stored fact, with `null` where the archive cannot support a stronger claim. The Spotify anchor-attempt counter is a spend budget that can decrease, so it is never presented as a count of completed looks. Certification appears only as `certified` and the separate nullable `logId`; uncertified rows expose recording metadata and links without Fluncle-authored findings.

Apple Music links from MusicKit appear on Fluncle's own pages, but machine-served identity answers report that platform as unsupported under the Apple Developer Program License Agreement's MusicKit redistribution limits. Spotify follow links use `/out/spotify/<trackId>` to resolve Fluncle’s archive track ID, never a caller-supplied Spotify ID. Unknown rows and rows without a stored Spotify destination return 404; successful redirects stay privately and briefly cached so each hop remains countable. This protects the metered mapping for crawler-born rows, while publish-born finding IDs can coincide with Spotify IDs; JSON-LD `sameAs` retains the raw identity URL. Identity lookup limits count keys, including every ISRC in a batch, against both a burst and a daily allowance. The limiter uses the edge-provided client IP or signed-in user ID, and its abuse alerts identify a hashed bucket rather than storing the IP address.

## Page eligibility and sitemap submission

The identity and indexability predicates answer whether a page exists and whether it allows indexing. Sitemap membership answers which indexable pages Fluncle actively submits. These are separate decisions.

**Sufficient identity** (`TRACK_PAGE_IDENTITY_WHERE`) decides whether the page **exists**: the archive can name the recording (a title and at least one artist credit) and no operator stamp has retired it (`dismissed_at`). Below it the route 404s. It is deliberately the lowest honest bar — a page for a row with no name is a page about nothing, and everything richer is evidence.

A catalogue recording that is not a public track also returns 404, even when it clears the identity test. Two kinds qualify: a recording lasting 15 minutes or more is a continuous mix, and a recording whose title carries a spoken-word qualifier is album commentary or an interview rather than music. The qualifier is `commentary`, `commentary track`, `interview`, or `track by track` with a space, hyphen, or en dash between the words (never any other character), matched case-insensitively only in qualifier position: a bracket group that is or ends with it (`(Commentary)`, `[Interview]`, `(LTJ Bukem Commentary)`), a dash segment that is or ends with it (`- Commentary`, `- Interview (Radio Edit)`, `- LTJ Bukem Commentary`), or a leading `Interview:` label. A bare word inside an ordinary title never matches, so "Interview With The Vampire" and a song called "Commentary" stay public. The row remains in the archive for record completeness; a certified finding always keeps its `/log` destination regardless of duration or title. Both conditions are one rule, `catalogueTrackPublicWhere` in `src/lib/catalogue-eligibility.ts`, whose SQL and script spellings are generated from one pattern list and pinned equal by a test; `src/db/public-track-visibility.ts` adds the finding exemption. The duration half uses the existing `LONG_FORM_MS` capture boundary.

Its client-side twin, `hasTrackPageIdentity`, is what a rendered LIST row calls before it decides whether to link into the destination at all, so a row the destination would refuse never gets a link.

**Evidence** (`TRACK_PAGE_INDEXABLE_WHERE`) decides whether the page is **indexed**. Four terms, and each is something a reader needs for the page to be worth landing on:

| Term                                                     | What it means for the page                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------- |
| `album_id is not null`                                   | it belongs to a record, so it sits in the graph rather than dangling |
| `release_date is not null`                               | it can be placed in time                                             |
| `album_image_url is not null`                            | it is a page about a record, not a text stub                         |
| `spotify_url is not null or apple_music_url is not null` | it can send you somewhere to hear it, which is the whole errand      |

plus `is_catalogue = 1` (a certified row's destination is `/log`, and a 301 must never be submitted for indexing) and `duplicate_of_track_id is null` (so is a stamped twin's).

The indexability predicate also applies the shared public catalogue rule. Tempo, key, ISRC, label, preview availability and sonic neighbours enrich the page without gating its robots directive. A sweep backlog does not revoke an otherwise indexable page.

A page that clears identity but not evidence serves **200**, carries every link, and remains crawlable and citable. It renders `noindex, follow` and stays out of the sitemap, as `/identity/<key>` and a below-floor `/album/<slug>` do.

### The submission tier

**Sitemap membership** (`TRACK_SITEMAP_WHERE`) requires the full indexability predicate plus at least one credit to a listed artist with **200 or more renderable tracks**. The artist qualifies through the same stored depth count the artist hub uses, and the shared artist visibility rule excludes unlisted acts. An artist's catalogue depth is a durable graph fact: ordinary crawling increases it, and analysis retries, capture queues and embedding work do not reset it. Deletions, dismissals and operator corrections can legitimately reduce it. Multiple qualifying credits still submit the track once.

This tier concentrates finite crawl demand around established artist catalogues. It favors catalogue depth rather than claiming musical quality; emerging artists and smaller catalogues can have indexable pages outside the submitted set. A page that passes indexability but falls below this submission tier still serves **200**, permits indexing and keeps its internal links. Sitemap exclusion changes neither page robots nor the destination's response.

### Shared definitions, separate decisions

[`src/db/track-page-indexability.ts`](../apps/web/src/db/track-page-indexability.ts) owns the schema, runtime and fixture forms of page indexability. The page evaluates its `tracks`-qualified form as a column of the row-loading select. [`src/lib/server/track-sitemap-membership.ts`](../apps/web/src/lib/server/track-sitemap-membership.ts) composes that predicate with the artist-depth rule once; sitemap shards, the per-kind lastmod and IndexNow's walk and live claim filters all use that membership definition. Sitemap membership implies indexability; indexability alone does not imply sitemap membership.

### Index-driven reads

Each IndexNow window seeks `track_id` through `tracks_catalogue_active_track_id_idx`. Each sitemap shard starts from the pages the daily walk recorded in `search_page_versions` and looks every track up by its primary key. Both apply the membership predicate in SQL and check credits through the track-artist primary key and each artist's primary key. Neither path loads the catalogue into application memory, uses offsets or counts the whole membership.

`is_catalogue` is internal bookkeeping, used to **select** and never to **render**.

## What the page shows

Every band is conditional, and an empty one renders nothing at all — no heading, no empty state, no apology (the [graph-page rule](./album-entity.md), applied here).

- **The masthead** — the cover, the title, the artist credits as `GraphLink`s into `/artist/<slug>` wherever the entity resolves.
- **The facts** — released, length, BPM, key, album, label, ISRC, in the `/log` field block's shape with its ratified labels. Every one is conditional. That matters most for the ones whose "absent" is a VALUE rather than a null: `tracks.duration_ms` is NOT NULL and the crawler writes `0` as its honest unknown, and `isrc`/`mb_recording_id` carry a legacy empty string. A sentinel that renders is the same defect as a dead control — `0:00` is a length the archive does not hold, and `"duration": "PT0M0S"` asserts a zero-length recording to a crawler on a page that can still be indexed. All three are converted to a real absence at the DTO boundary, once, so the rendered field and the structured-data key disappear together.
- **The bounded preview** — the `/api/preview` relay, which serves only the official short clip a rights-holding service publishes (a stored Deezer URL, a fresh one by ISRC, Apple's exact-by-ISRC clip, then the keyless iTunes fallback). **Fluncle serves no full song from this page**; the captured full song is a private analysis artifact and is never a playback source. The control renders only when the archive holds a short-source anchor at all, and a relay that comes back empty returns the shared player to idle rather than erroring.
- **The outbound destinations** — one control per service the archive actually stores an exact link for. Nothing is composed from a search term: a wrong link is worse than an absent one. YouTube rides its officialness gate. Discogs is deliberately **not** here — it is a release database, not somewhere to hear a record — and rides the structured data's `sameAs` instead.

### Beatport is rendered, never asserted

The Beatport resolver reads the public search page through Firecrawl because direct Worker requests receive 403; it does not use the partner-gated API or a client ID copied from Beatport's web player. It matches only an exact ISRC from the search page's `__NEXT_DATA__`, then stores only a track URL that Beatport rendered as a link. A matching result without a rendered link is a miss: a fabricated slug can serve a track while echoing that wrong slug as canonical. A missing or malformed data island is a failed lookup, not a clean miss. Scraped key, BPM, genre, label, and length are discarded; the stored URL stays out of derived search and AI corpora.

`tracks.beatport_url`'s §F rail in `db/schema.ts` keeps the URL out of every derived corpus, because Beatport's terms bar using its content for text/data mining or for feeding AI. **A `sameAs` graph is a derived corpus** — `log-schema.ts` says in its own words that it exists "for crawlers + AI answer-engines" — and the certified `/log` page's `musicRecordingJsonLd` already withholds it. That shipped behaviour is the specification.

Spotify `sameAs` values in structured data remain direct Spotify identity URLs even when visitor links use Fluncle's `/out/spotify/` redirect. A redirect URL inside `sameAs` would assert that the recording is identical to Fluncle's redirect resource instead of the Spotify recording; `log-schema-hop-carveout.test.ts` checks both the absence of hop URLs and the presence of the direct identity link.

This page is the first surface that both renders a Beatport link _and_ composes a `sameAs` array from its outbound destinations, so it needs an explicit exclusion rather than an absence. The seam is `SAME_AS_EXCLUDED_LISTEN_KINDS` / `sameAsUrls` in [`apps/web/src/lib/track-page.ts`](../apps/web/src/lib/track-page.ts): the route's `head()` builds its `sameAs` input through it rather than mapping the destinations itself, the exclusion is keyed on the destination **kind** so it survives a rename or a URL-shape change, and `track-page.test.ts` fails if a future edit lets the kind through. The rendered control is untouched.

- **"Close in sound"** — the neighbours, and the half of the page that makes the archive traversable.
- **More tracks on the record** — up to 12 other tracks on the same record, from the album page's own catalogue read (`listCatalogueTracksByAlbum`), in its order.
- **More tracks by the artist** — up to 12 tracks credited to the primary artist (the lowest-position listed, non-remixer credit) on other records, newest release first, already released. `listCatalogueTracksByArtist` seeks `track_artists_artist_id_idx`, ranks the artist's rows into a `MATERIALIZED` winner set, and hydrates album covers only for those winners.

  Both bands render in the unlit register through `UnlitTracks`, the album page's row component, so each row links to its own `/track/<trackId>` exactly when `hasTrackPageIdentity` holds. Both reads keep findings out (the record read through its finding anti-join, the artist read through `is_catalogue = 1`): a finding on the same record or by the same artist belongs to "Recommended by Fluncle", which links it to `/log`. Neither band repeats the page's own recording (its track id or its `matchKey` identity), a track "Close in sound" already shows, or a track the record band already shows. Each optional track band has a 1-second end-to-end budget and disappears on timeout, read failure or an already-full database gate; a page rendered without one is served `no-store` and never replaces the edge-cached copy. Queued admission is cancelled at the deadline; accepted remote SQL retains its slot until it settles. Neither band carries a visible heading: every row is uncertified, and DESIGN.md's Unlit Rule leaves a homogeneous uncertified block unheaded. `More tracks on <record>` and `More tracks by <artist>` are each section's screen-reader heading and its list's `aria-label`, the same strings the album, artist and label pages use.

- **"Recommended by Fluncle"** — the closing band of [related findings](./album-entity.md#a-findings-free-page-closes-on-related-findings): findings on the same record, then by the same artists, then on the same label, filled with the newest, leaving out any finding "Close in sound" already shows. It is the page's forward route into `/log` when the recording has no embedding and so no neighbours. The related query excludes the resolved sonic-neighbour IDs before ranking and requests four cards.

## Sonic neighbours

`/log`'s "more like this" asks a question about **findings** and scans the certified corpus. This one asks a question about **music**, so it ranks `tracks` without a findings predicate and LEFT-joins findings only after the winners are bounded; a certified neighbour competes on exactly the same terms as an uncertified one. The register a neighbour renders in is decided by whether it carries a coordinate, never by the query.

All four of [AGENTS.md](../AGENTS.md)'s database rules bind the diagnostic SQL path: the probe binds as a **raw blob**, the ranking happens **in SQL** and returns the ~8 winners rather than a column of vectors, there is exactly **one probe** so it is one pass (never `union all` branches over a CTE), and there is **no `libsql_vector_idx`**. The scan is exact only within its bounded candidate relation; complete-corpus recall belongs to Sonar and is never implied by this diagnostic.

The scan ranks into a two-column `(track_id, distance)` `MATERIALIZED` winner relation before it reads findings or album metadata. The materialization fence prevents SQLite from flattening those lookups back into the candidate sort, and winner-first primary-key hydration bounds all three album lookups to the final limit. This changes the cost of metadata hydration only: exact vector scoring still visits the filtered embedded corpus and remains linear in that candidate count.

### The tempo pre-filter

The exact scan carries the btree pre-filter AGENTS.md's hosted rail prescribes, the same shape `/mix`'s candidate scan already ships. **This one is on tempo, and the axis is a choice about the surface.** `key` is right for a mix (a harmonic move is defined on it) and wrong for "close in sound", because two recordings in unrelated keys can sit next to each other in the embedding space. Tempo is the opposite: a 90 BPM record is not close in sound to a 174 roller in anyone's ears, the page already prints BPM as one of its facts, and `tracks_bpm_idx` is a plain btree on the column. `galaxy` is unavailable by construction — `findings.galaxy_id` exists only on the certified half, and this band scans both registers.

The window is ±8% of the target's tempo (±14 BPM at 174). A hard filter has a cost and it is stated rather than hidden: a candidate with an unmeasured tempo, or a genuinely distant one, leaves the candidate set. Two degrades keep it from ever making the band _worse_ than the unfiltered answer — a target with no measured tempo has no window to build and scans unfiltered, and a windowed scan that comes back short of the limit is re-run unfiltered and the wider answer is used. That is one extra bounded query in the sparse case, which is the cheap case, and none in the dense case, which is the one the pre-filter exists for.

### The page is edge-cached

`/track/<trackId>` is enrolled in the entity **detail** tier (`edge-cache.ts`), 300s fresh / 3600s stale-while-revalidate. It earns that tier on both halves rather than inheriting it: its content is one row's enrichment plus its neighbours, so a re-enrichment should surface inside minutes exactly as it should on `/log/<id>` or `/album/<slug>`; and the invalidation is explicit rather than left to the window — `track` is an `EntityCacheKind`, and `getTrackEntityPurgeTargets` returns the track's own page alongside its artist/album/label pages, so every write path that already calls `purgeTrackEntityPages` evicts it too. The purge targets are the track's own page and its entity pages, never its siblings' or neighbours' track pages: a band row on a sibling page refreshes on that page's next render, after 300s/3600s for a browser navigation and up to the 7-day store for other clients, crawlers included, unless a wider purge reaches it first. Every band row links by the stable `track_id`, so a stale row still reaches the right page, which redirects once the track is certified or stamped as a twin and answers 404 once an operator dismisses it.

The Worker store keeps detail entries for 7 days while the client still sees 300s/3600s: every client requires an asset header whose referenced `/assets/` paths all exist in the current client build output. A browser navigation (`Sec-Fetch-Mode: navigate` or `Sec-Fetch-Dest: document`) reuses a compatible entry inside that window and otherwise renders fresh, while other clients reuse a compatible entry for the full 7 days without rendering or refreshing. That is safe only because every writer purges what it changes: the Worker write paths purge through `edge-cache.ts`, and the catalogue-prune scripts, which write straight to the database, purge the pages their deletes, merges, splits and restores change through the zone API (`apps/web/scripts/lib/edge-cache-purge.ts`). After any backfill or direct database edit that changes what a public detail page renders, run `bun run --cwd apps/web cache:purge` with the changed paths, or with no paths to wipe the store; crawlers see the change only after that purge or expiry. Release-sensitive pages (`/`, `/tracks`, `/fresh`, `/artist/<slug>`, `/label/<slug>`) cap every window at the next UTC midnight, so no client receives a previous day's entry.

The shared cache builds keys from the canonical origin and drops query parameters, so detail pages enroll only their slashless, queryless URL. A trailing slash would miss the purge target, and a query variant could collide with the canonical page. Personalized and interactive routes stay outside this public cache. Entries remain available for one extra error-only day beyond retention, so when a render fails an older asset-compatible entry, including one from before the midnight cap, can replace an error page. Incompatible or headerless HTML never serves, even on render errors.

It matters more here than anywhere else in that tier: this is the surface with six figures of crawlable URLs behind it. A healthy enabled Sonar request still pays the complete-corpus vector lookup before winner hydration; an off or unavailable engine omits the optional band promptly.

Sonar is the complete-corpus serving path, behind its own dark flag (`sonar_track_enabled`, default off — see [vector-serving.md](./vector-serving.md)). When the flag is off or the enabled engine is unavailable, the public page promptly omits the optional band instead of starting a remote SQL scan. A healthy empty Sonar answer also remains an empty band. The bounded Turso builder stays explicitly available for diagnostic parity, where its candidate ceiling is understood; it is not a public fallback.

## The sitemap at catalogue scale

`/track/<trackId>` gets its own child kind, `tracks`, split into a fixed number of shards.

**Fixed shards by track ID.** `SITEMAP_TRACK_SHARDS` is 16. MusicBrainz-derived IDs start with `mb_` and a hex digit, and those digits spread evenly, so shard 1 holds every ID below `mb_1`, shards 2 to 15 hold one digit each, and shard 16 holds `mb_f` and everything above it. The shard number alone gives the range, so a request needs no count and no boundary seek, and a track never moves between shards. The sitemap index always lists all 16; a shard with no members answers an empty `<urlset>`, and a higher number answers 404 without a database read.

**A shard must build inside 30 seconds.** A stale edge entry refreshes in `waitUntil`, which Cloudflare cancels 30 seconds after the response, and a cancelled refresh leaves the old copy in place. Most of a build is waiting for database pages that are not in Turso's cache, so a shard looks up only the tracks the daily walk recorded, about 1,000, and reads its range as four parts at once. Uncached builds took 2.5 to 5 seconds on hosted Turso, and the same rows read as one query took 12 to 16. Build time grows with the submitted set, not the catalogue. Raise the shard count before an uncached build approaches the limit, and measure on a shard nobody has read recently: a repeat read takes under a second. Track shards stay fresh at the edge for 24 hours because their dates change only with the daily IndexNow walk; the index and the other children stay fresh for an hour.

**The window is in SQL.** Artists, labels, albums and logbook entries derive the requested child's boundary through capped keyset seeks, then read exactly one SQL window; the builder does not slice those bags a second time. Findings and galaxies remain in memory because their established concatenated or derived order is not served by an existing index; changing either would require a separate schema decision.

**A track entry carries the observed content-change date.** The daily IndexNow walk fingerprints the fields its public page displays and records the first observation of each material version in `search_page_versions`. Track shards read their candidates from that ledger, and the sitemap index seeks the newest still-submitted version through the kind/date index. A track joins the sitemap at the first walk that observes it, and leaves as soon as a rebuild finds it outside the membership rule; release dates and processing attempts do not stand in for page changes. Editing a track's title moves its own observed date. Related artist, album and label dates move when their own displayed facts or maintained counts and release summary change.

The static `pages` child reads only the timestamps and launch gates its fixed URLs need. It does not count entity pages; those three cardinality queries belong to the sitemap index alone. `sitemap-data.integration.test.ts` verifies the query boundary and parity of the index and child timestamps against the actual rows.

## The tier still has no name

The rule that governs every string on this page and every row that links into it (DESIGN.md's Unlit Rule; [album-entity.md](./album-entity.md)):

> The tier has no public name. It is never introduced, never named, never given a noun, and never counted aloud.

The destination does not change that. A page is not a name, and a link is not a claim. The page speaks in the catalogue register — it says what the recording is, plainly, and never says what Fluncle thinks of it. Across the surfaces that now link into it (the entity pages, the `/tracks` hub, `/fresh`, the front door's release band, search, and the `list_tracks` API/MCP row, whose `url` is this destination for an uncertified row and the `/log` page for a finding — the same link the hub row makes, decided by the same identity predicate), the unlit row is still coverless, coordinate-free, dust-inked, and carries no gold at rest or on hover. The only thing that changed is where it goes.
