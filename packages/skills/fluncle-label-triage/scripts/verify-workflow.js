export const meta = {
  description:
    "Second-opinion pass over a triage round's medium/low-confidence dnb / not_dnb verdicts: an independent agent tries to REFUTE each one with fresh evidence; only verdicts that survive at high confidence are promoted to 'clear'",
  name: "label-dnb-verify",
  phases: [{ detail: "Refute-framed re-research, one agent per batch", title: "Verify" }],
};

const CONFLATION = {
  properties: {
    dnbStrandWorthRecovering: {
      description:
        "True when one of the conflated labels IS a drum & bass / jungle catalogue Fluncle would crawl once separated. False when the entity is broken but no strand is in lane.",
      type: "boolean",
    },
    keep: {
      description:
        "The strand that should remain on this MBID: name it with its catalogue-number scheme and the evidence that ties it there.",
      type: "string",
    },
    moveOut: {
      description:
        "The foreign release(s) to move, each with its catalogue number, artist, year and the evidence that it belongs elsewhere.",
      type: "string",
    },
    trap: {
      description:
        "Optional: anything that makes the obvious move BACKWARDS — the entity's own metadata or Discogs url-rel describing the strand being moved out, a third same-named label, or a reverse split where the in-lane half is the one that must move.",
      type: "string",
    },
  },
  required: ["dnbStrandWorthRecovering", "keep", "moveOut"],
  type: "object",
};

const VERIFY_ITEM = {
  properties: {
    agrees: {
      description: "True when your own verdict matches the original bucket (dnb / not_dnb).",
      type: "boolean",
    },
    confidence: { enum: ["high", "medium", "low"], type: "string" },
    conflation: CONFLATION,
    evidence: {
      description:
        "One line: the concrete NEW finding that confirmed or refuted the original (artists seen, Discogs styles, release titles). Never a restatement of the original evidence.",
      type: "string",
    },
    name: { type: "string" },
    slug: { type: "string" },
    verdict: { enum: ["dnb", "not_dnb", "unclear"], type: "string" },
  },
  required: ["slug", "name", "verdict", "confidence", "agrees", "evidence"],
  type: "object",
};

const VERDICTS = {
  properties: { verdicts: { items: VERIFY_ITEM, type: "array" } },
  required: ["verdicts"],
  type: "object",
};

const cfg = typeof args === "string" ? JSON.parse(args) : args;
const { file, enabled, disabled, total, batch } = cfg;
if (!file || !total) {
  throw new Error(`args did not resolve: ${JSON.stringify(cfg)?.slice(0, 200)}`);
}
if (!cfg.roundDir) {
  throw new Error("roundDir must name a durable round directory outside session scratch");
}
const manifest = `${cfg.roundDir}/manifest.jsonl`;
const shellPath = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const evidenceCommand = (slice, count, census = false) =>
  `\`fluncle admin labels evidence <mb_label_id> [<mb_label_id> ...]${census ? " --census" : ""}${cfg.refresh === true ? " --refresh" : ""} --out ${shellPath(`${cfg.roundDir}/${slice}`)} --manifest ${shellPath(manifest)} --timeout ${Math.min(540, 240 * count)}\` (repo root; use \`bun apps/cli/src/cli.ts admin labels evidence …\` when the installed CLI predates batch evidence)`;

const starts = [];
for (let s = 0; s < total; s += batch) {
  starts.push(s);
}

const CONCURRENCY = Math.max(1, Number(cfg.concurrency) || 6);
const pooled = async (thunks) => {
  const out = Array.from({ length: thunks.length }, () => null);
  let next = 0;
  const lane = async () => {
    while (next < thunks.length) {
      const i = next++;
      out[i] = await thunks[i]().catch(() => null);
    }
  };
  await parallel(Array.from({ length: Math.min(CONCURRENCY, thunks.length) }, () => lane));

  return out;
};

const EVIDENCE_PATIENCE = `Run ONE command for all MBIDs in your slice, in the foreground, with the Bash tool timeout 600000. The CLI fetches labels serially under shared source limiters and writes complete evidence files atomically. Read the printed text summaries first: they include MB release credits/catalogue/date/format/status/barcode, Discogs profile/parent/sublabels/top artists/release sample and aggregate styles, Beatport facets, and each Apple barcode match and genre. Open saved JSON with the file-read tool only for an omitted field, using the layout below. Supplemental lookups also run in the foreground with Bash tool timeout 600000, one artist per Bash call. If any call hands back a running task, use its blocking completion tool with the task id until it ends. If no blocking completion tool is available, return the missing lookup to the coordinator; output files are result artifacts, never completion signals. Single-label calls default to 240 s; this batch allows 240 s per label, capped at 540 s below the 600 s tool timeout. Exit 124 or a failed manifest entry means collection is incomplete: the coordinator resumes from cache at lower concurrency before any verdict. A collection failure is not an \`unclear\` genre ruling.`;

const EVIDENCE_SHAPE = `JSON shape: top-level \`label\`, \`fetchedAt\`, \`ok\`, \`partial\`, \`requests\`, \`errors\`, \`sources\`. \`sources.<name>\` has status \`ok|partial|error|no_link|not_configured|skipped\`; \`data\`, \`errors\`, \`note\`, \`cached\` may be absent. \`?\` optional; Count: \`{name:string,count:number}\`.

- MB data: optional \`label\`, \`releases\`, \`census\` objects. \`sources.musicbrainz.data.releases.releases[]\` items: \`{artist:string,title:string,mbid:string,barcode:string|null,catno:string|null,date:string|null,format:string|null,status:string|null}\`. \`releases\` OBJECT: numeric \`releaseCount\`, \`releasesRead\`, \`variousArtistsReleases\`, plus \`firstCreditArtists[]:{mbid:string,name:string,releases:number}\`. \`census.firstCredits[]:{artistMbid:string,artistName:string,recordings:number}\`; numeric \`recordingsCounted\`, \`uncreditedRecordings\`, \`pagesFetched\`, \`releaseCount\`, \`releasesRead\`; \`sampled:boolean\`, \`caveat:string|null\`. Imprints: \`label.labelRelations[]:{direction:string,mbid:string,name:string,type:string}\`. Nullable: label area/country/disambiguation/type and lifeSpan begin/end are string|null; labelCode is number|null.
- Discogs data: optional \`label\`, \`releases\`, \`styles\`, \`candidates\`. \`sources.discogs.data.releases.sample[]\` items: \`{artist:string,title:string,catno:string|null,format:string|null,year:number|null}\`. \`releases\` OBJECT: \`releaseCount:number\` and \`sources.discogs.data.releases.topArtists[]:{name:string,releases:number}\`. No item styles: \`sources.discogs.data.styles.styles[]\` and \`.styles.genres[]\` are Count arrays over releases; numeric releasesRead/labelReleasesListed/viaRelease/viaSearch. \`label\` has profile/name/url strings, numeric id/sublabelCount, string[] sublabels/urls, parentLabel null or \`{id:number,name:string}\`. \`candidates[]:{id:number,title:string,url:string}\` are unverified namesakes.
- Beatport data: \`sources.beatport.data.genres[]:{name:string,count:number,share:number}\` (share 0–1); \`subGenres\`/\`topArtists\` Count arrays; \`trackCount:number\`, \`sampledTracks:number|null\` (number: newest N only), \`labelUrl\`/\`tracksUrl\` strings. No releases.
- Apple data: \`found\`/\`looked\` numbers, \`genres\` Count array, \`sources.apple.data.releases[]:{barcode:string,mbTitle:string,found:boolean,artistName?:string,collectionName?:string,copyright?:string,primaryGenreName?:string}\`. Match fields optional; unmatched: barcode/mbTitle/found only.`;

const brief = (
  start,
) => `You are the SECOND OPINION on crawl-seed label verdicts for **Fluncle**, a drum & bass archive. A first researcher already ruled each label below \`dnb\` or \`not_dnb\` at medium or low confidence. Fluncle's crawler only STORES tracks from \`enabled\` (dnb) labels, so a wrong "dnb" pollutes a public DnB archive and a wrong "not_dnb" silently loses good music. Your job is to TRY TO REFUTE each verdict with evidence the first pass did not cite. Default to doubt: a verdict you cannot independently confirm stays unconfirmed.

## Read first
Read \`.agents/skills/fluncle-label-triage/references/worker-rulings.md\` (repo-relative) once with the file-read tool before your first label. It contains the standing rulings and DSP oracle ladder for this pass.

## Your slice
Read the JSON array at \`${file}\` and take **items [${start}, ${start + batch})** (0-indexed, may run past the end — just take what exists). Each item has \`name\`, \`slug\`, \`mb_label_id\` (the EXACT MusicBrainz entity — never research a same-named label), the first pass's \`verdict\`, \`confidence\`, \`evidence\` and \`notable\`.

## Calibrate to the operator's real boundary
- Already ENABLED (DnB, in scope): read \`${enabled}\`
- Already DISABLED (out of scope): read \`${disabled}\`
Read BOTH before judging. Majors, subsidiaries, distributors and aggregators are OUT even when they carry DnB; DnB-specific media brands (Drum&BassArena, UKF, Knowledge) are IN; house/techno/trance/EDM/trap/dubstep/grime/UKG/pop/rock/jazz/reggae labels are OUT. Jungle and every DnB subgenre (liquid, neuro, jump-up, techstep, drumfunk, halftime, ragga jungle, jungletek-dominant) are IN.

## Method — look for what the first pass did NOT look at
1. **The evidence command with the census, once for your batch**: ${evidenceCommand(`verify-${start}`, Math.min(batch, total - start), true)}. The census reads first credits over up to five MusicBrainz pages (roughly 400 releases on a large label), far past the 25 releases a first pass usually read; the Beatport genre facet, Apple's genres and Discogs' per-release styles are the rungs a first pass most often skipped. Each source reports a \`status\` and its own \`errors\`. ${EVIDENCE_PATIENCE}

${EVIDENCE_SHAPE}
2. **Do not write fetchers.** Never curl MusicBrainz, Discogs, Beatport or Apple for anything the command returns: it holds the rate limits every worker shares, retries, and caches.
3. **The artists' own pages** when the first pass already cited the label's Discogs styles: \`firecrawl scrape <artist url>\` or WebFetch.
4. **Web** only for what is still open: the label's own Bandcamp / SoundCloud / RA bio.

## Rules
- \`agrees: true\` ONLY when you reach the same bucket from your OWN evidence. Restating the first pass's evidence is not confirmation.
- \`confidence: high\` ONLY when the catalogue is unambiguous on what you read — every (or nearly every) release in one lane, or a clear major/distributor/aggregator shape.
- A label whose MBID mixes two real labels' catalogues (conflation) is \`unclear\` when a DnB strand needs recovering, otherwise \`not_dnb\`; name the conflation. For an \`unclear\` conflation, FILL THE \`conflation\` OBJECT: the upstream MusicBrainz split brief is generated from it, so a conflation named only in \`evidence\` never reaches the editor. Give the strand that stays (with its catalogue-number scheme), each release that moves (catalogue number, artist, year, and why it belongs elsewhere), whether a drum & bass catalogue is worth recovering, and any \`trap\` that makes the obvious move backwards.
- A label with too little evidence to call stays \`unclear\` / \`low\`. Do not rescue a guess with a better guess.
- A mixed label (meaningful DnB minority on an off-lane label, or a recurring off-lane act on a DnB label) is \`unclear\` here — the census pass handles carving, not you.

## Output
One entry per label via the structured schema. Do not write any files.`;

phase("Verify");

const model = cfg.model || "opus";
const results = await pooled(
  starts.map(
    (s) => () => agent(brief(s), { label: `verify ${s}-${s + batch}`, model, schema: VERDICTS }),
  ),
);
const verdicts = results.filter(Boolean).flatMap((r) => r.verdicts || []);
log(`verified ${verdicts.length}/${total}`);

const confirmed = verdicts.filter((v) => v.agrees && v.confidence === "high");
const counts = {
  confirmed: confirmed.length,
  confirmedDnb: confirmed.filter((v) => v.verdict === "dnb").length,
  confirmedNotDnb: confirmed.filter((v) => v.verdict === "not_dnb").length,
  refuted: verdicts.filter((v) => !v.agrees).length,
  total: verdicts.length,
  unsure: verdicts.filter((v) => v.agrees && v.confidence !== "high").length,
};
log(JSON.stringify(counts));
return { counts, verdicts };
