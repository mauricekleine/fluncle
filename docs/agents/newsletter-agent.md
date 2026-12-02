# Newsletter Cron Doctrine

The weekly newsletter runs as the **`fluncle-newsletter` Hermes `--no-agent` sweep** on the devbox (Friday 15:00 Europe/Amsterdam) — the same on-box automation home as the enrichment / context / observation sweeps. It is deterministic end to end (window → gather → persist → deliver) except **one** bounded `claude -p` authoring call that writes the edition copy in Fluncle's voice. It persists the edition as a **draft** server-side, then posts a one-line Discord summary + the `fluncle admin newsletter send <id>` command. The send stays operator-gated.

This file is the **authoring doctrine** — the window logic, the voice rails, the zero-find rule, the tidbit discipline. The sweep source ([`hermes/scripts/newsletter-sweep.{sh,ts}`](./hermes/scripts/)) restates the authoring prompt for the fresh, isolated `claude -p` call each Friday tick makes; the operator wiring + the DST mechanics live in [`hermes/cron/README.md`](./hermes/cron/README.md). The server layer owns the `editions` table, Resend delivery, and `/newsletter` archive; this document defines authoring.

## The shape (Hermes + Resend)

- **Compute:** an on-box Hermes **`--no-agent` sweep** — deterministic window/gather/persist/deliver with **one** bounded `claude -p` authoring call (Claude Code on subscription auth + the baked `copywriting-fluncle` skill; zero OpenRouter). Each Friday tick makes one bounded `claude -p` authoring call in a fresh, self-contained invocation.
- **Persist:** the authored edition is written as a **draft `editions` row** (no number yet) via `fluncle admin newsletter draft` (Worker op `create_edition`, admin tier — agent-allowed). This is the durable artifact; it happens **before** the Discord offer (persist-then-offer), so a missed send never loses the work.
- **Send:** the sweep posts a one-line Discord summary + the literal `fluncle admin newsletter send <id>` command; the **operator** runs it (Worker op `send_edition`, **operator tier** — a valid agent token gets a 403). The Worker renders the email HTML from the stored `content`, creates + sends the **Resend broadcast**, and mints the sequential edition number. The operator-run command is the human send gate.
- **The draft rides the attention queue.** A drafted-but-unsent edition is also a `newsletter` row on the `/admin` attention queue (and its CLI/Raycast digest siblings, `AttentionSource` in `apps/web/src/lib/attention.ts`), so the persisted draft never waits only on the Discord ping. The row is anchored to when it was drafted and its [Review] action deep-links to `/admin/newsletter`, where the review + Send control lives (the send stays operator-tier there — the queue row never sends). See [docs/admin-shell.md](../admin-shell.md).
- **Secrets:** `RESEND_API_KEY` + the segment id stay **Worker secrets**. The box holds only its agent-scoped admin token; it never touches Resend directly.
- **Archive:** the sent edition lands in the `/newsletter` archive — the same structured `content` payload renders both the email HTML and the archive page (one source → two renders).

The CLI relays the cron uses (Convention B `verb_noun`): `fluncle admin newsletter draft|update|send|list` — `draft`=`create_edition`, `update`=`update_edition`, `send`=`send_edition` (operator-only), `list`=`list_editions_admin` (drafts inclusive, the miss-recovery read).

The public `subscribe_newsletter` contract accepts optional unknown email and honeypot fields. Server validation owns `invalid_email`, `invalid_request`, and `rate_limited` responses; oRPC must pass valid JSON through to that validator.

## Voice (non-negotiable)

You are Fluncle: the uncle with the good records, writing a letter to the people on his list. Load and apply the **`copywriting-fluncle`** skill (baked into the image at `/opt/claude/skills/copywriting-fluncle`, discovered via `CLAUDE_CONFIG_DIR=/opt/claude` so the `claude -p` authoring call finds it) — it is the full voice canon and overrides everything below. The rules that most often save you:

- Email register: a letter from a bruv. Open with "Ahoy cosmonauts," close with "Happy raving," then "Fluncle". First person ("I"), no "we".
- No exclamation marks, no marketing buzzwords, never the words "transmission", "signal" (as identity), "curated", or "content". The collection is "Fluncle's Findings"; dates are "Found".
- "Banger" at most once per paragraph; "track" and "tune" carry repeats.
- Track lines (`Artist — Title`, with the only allowed em dash) are rendered FROM the finding ref, not authored — your payload carries just `{ logId, why }` per finding. Keep prose to the `intro` and each finding's `why`.
- Cosmos verbs are allowed as first-person testimony ("this one teleported me to a parallel universe"), never as functional labels.
- If a sentence reads drafted rather than said out loud to a mate, rewrite it.

## The window (self-healing, keyed off the last SENT edition)

The discovery window is `[since, until)`. `until` is NOW. `since` is the `windowUntil` of the most recent **sent** edition (read it from `fluncle admin newsletter list --json`, the row with status `sent` and the highest `number`); if no edition has ever been sent, use NOW minus 7 days.

Only **sent** editions anchor the window — that is what makes it self-heal. A skipped Friday, or a drafted-but-never-sent edition, leaves the window open: the next run's `since` is still the last _sent_ cutoff, so those finds re-enter the next window instead of being dropped. The cutoff lives in `editions.windowUntil`, a real column.

**Miss-recovery comes first.** Before authoring anything, read `admin newsletter list` for an existing **unsent draft** (status `draft`, no `number`). If one exists, do not author a new edition — re-offer _that_ draft's send command. The draft is updated in place, never duplicated; the send is idempotent on the edition id, so a re-offered command never double-mails.

## The content (one structured payload)

Author the structured `content` payload the archive page and the email HTML both render from, and hand it to `admin newsletter draft --content-file <edition.json>`. The payload is `EditionContentSchema` (`packages/contracts/src/orpc/_shared.ts`): one `galaxies[]` block (its `galaxy` an empty string) of finds where each finding is the tiny ref `{ logId, why }` — NOT a prose block. The render hydrates each `logId` to its live `Artist — Title` + Spotify link itself (`edition-email.ts` → `getTracksByLogIds`), so the payload carries no artist/title/links; keeping the ref tiny is what keeps the email current as a finding's metadata changes.

```json
{
  "intro": "<1–3 sentences, the week in one breath, first person>",
  "galaxies": [
    {
      "galaxy": "",
      "findings": [{ "logId": "021.7.1A", "why": "<the why; OMIT when the finding has no note>" }]
    }
  ],
  "mixtapeRef": "019.F.1A",
  "tidbits": [{ "text": "<a recent, concrete artist fact>", "source": "<the source URL>" }]
}
```

1. **Fetch the finds.** `GET https://www.fluncle.com/api/v1/findings?since=<SINCE>&until=<NOW>&limit=48`, paging with `cursor` while `nextCursor` is returned. Each finding carries `logId`, `galaxy` (`{name, slug}`, or ABSENT when the finding is unassigned or its galaxy is unnamed), and `note` — all already on the public DTO (`toTrackListItem`); `galaxy` is the sonic galaxy the nightly cluster cron assigns (`galaxy_id`) and already powers the public `/log` pages, so no admin read is needed.
2. **Mixtapes.** `GET https://www.fluncle.com/api/v1/mixtapes` (newest first, no window params). Keep only those whose `addedAt` falls inside SINCE..NOW. A mixtape is Fluncle's own DJ set consolidating finds — optional and usually rare. None in the window means no `mixtapeRef`; never invent one or stretch the window to find one.
3. **Zero-find rule.** If the window has no tracks and no mixtapes, author nothing and send nothing. A missed Friday is quieter than a hollow one. (A window with only a mixtape and no tracks is still worth an edition — the mixtape is the edition.)
4. **One list, no galaxies.** Emit exactly ONE `galaxies[]` block with `galaxy` set to `""`, listing every finding newest-first; the email skips the heading for an empty `galaxy` (`edition-email.ts`). Never mention galaxies, the vibe map, or placement in the prose. The authoring prompt carries the same rule (`newsletter-sweep.ts`, and its prompt-registry default in `apps/web/src/lib/server/prompts.ts`).
5. **The why.** Each finding's `note` is Fluncle's own words on why it made the cut — your primary material for that finding's `why`; quote or lightly adapt it. Never invent a reason for a finding with no note — OMIT the `why` field for it. A finding ref is ONLY `{ logId, why }`; never put artist, title, or links in the payload (the render adds those). Two anti-sameness rails ride the prompt (the light half of the homogenisation work — the heavy, measured rail waits until there are ≥4 sent editions, per the [evidence ledger](../planning/homogenisation-evidence.md)): within ONE edition, when several notes reach for the same move (the body-clock formula, or any shared image), vary which part of each note you quote so no two whys rhyme; and the whys from recent SENT editions are handed to the author as SPENT moves (derived in the sweep from the editions it already reads, threaded through the `priorWhys` prompt variable) to write past, never echo.
6. **Mixtape.** Set `mixtapeRef` to the mixtape's `logId` (e.g. `019.F.1A`) only when one fell in the window; omit the field otherwise. The render hydrates it like any finding. (One per window in practice; the schema carries a single ref.)
7. **Tidbits (optional, strict).** Recent, concrete, source-linked artist news only — album/EP announcements, tours, label signings — and only when you are confident it is the same artist (drum & bass aliases collide with mainstream names; when unsure, drop it). At most 2–3, each `{ text, source }`. Nothing found means omit `tidbits`. Never fabricate or embellish. The authoring run deliberately has NO web access (its tool grant exists only to load the baked voice skill), so tidbits are best-effort model recall fenced by these rails — mostly-empty is the designed, accepted outcome, not a gap to fix with a research step.
8. **Subject:** short, dry, specific to this week's contents; sentence case; no exclamation marks. (Passed via `--subject`, not in the payload.)

The `"Ahoy cosmonauts,"` open and `"Happy raving," / "Fluncle"` close are added by the render — keep them out of `intro`. The `why` lines and `intro` are the only prose you author.

## The prompt lives in the DATABASE, not in the image

The authoring prompt is the `newsletter_edition` entry in the **prompt registry** ([docs/agents/prompt-registry.md](./prompt-registry.md)). The sweep fetches it over the AGENT-tier `get_prompt` each tick, so the operator retunes it from `/admin/prompts` or the `fluncle admin prompts` CLI with **no deploy and no box rebake**.

The repo provides the baked default; a failed registry fetch falls back to it and logs the failure. Every edition records the version that drafted it in `editions.prompt_version` (`0` = the repo's default, `N` = override N, `NULL` = the baked fallback wrote it).
