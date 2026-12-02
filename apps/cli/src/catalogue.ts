import { readFileSync } from "node:fs";
import { type Command, Option } from "commander";
import { configureCommand, type JsonOptions, parseListLimit } from "./commander-setup";
import { printJson } from "./output";

type CatalogueListOptions = {
  json: boolean;
  lens?: string;
  limit?: string;
};

type CatalogueRankOptions = {
  json: boolean;
  limit?: string;
};

type CrawlOptions = {
  dryRun: boolean;
  json: boolean;
  limit?: string;
  maxHop?: string;
  phaseFile?: string;
};

export function registerCatalogue(admin: Command): void {
  const catalogue = configureCommand(
    admin
      .command("catalogue")
      .description("The catalogue (uncertified tracks): the crawler + its ranking"),
  );

  catalogue.action(() => {
    catalogue.outputHelp();
  });

  catalogue
    .command("rank")
    .description("Run one tick of the ranking sweep (nearest finding + capture priority)")
    .option("--limit <limit>", "Candidates per tick (default 250)")
    .option("--json", "Print JSON", false)
    .action(async (options: CatalogueRankOptions) => {
      const { catalogueRankCommand } = await import("./commands/admin-catalogue");
      await runCatalogueRank(options, catalogueRankCommand);
    });

  catalogue
    .command("demand")
    .description("Reorder crawl/capture priority from Simple Analytics pageviews (one tick)")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions) => {
      const { catalogueDemandCommand } = await import("./commands/admin-catalogue");
      const summary = await catalogueDemandCommand();

      if (options.json) {
        printJson({ ok: true, summary });
        return;
      }

      if (!summary.configured) {
        console.log("Simple Analytics is not configured — demand left untouched (a clean no-op).");
        return;
      }

      console.log(
        `Read ${summary.pagesRead} page(s) over ${summary.window.start}…${summary.window.end}. ` +
          `Demanded ${summary.demandedArtists} artist(s) + ${summary.demandedLabels} label(s) ` +
          `(${summary.unknownSlugs} unknown skipped); scored ${summary.tracksScored} track(s), ` +
          `promoted ${summary.frontierPromoted} frontier node(s).`,
      );
    });

  catalogue
    .command("list")
    .description(
      "The ranked catalogue: closest to a finding (ear), next to capture, or wrong audio",
    )
    .option(
      "--lens <lens>",
      "ear (default), capture, long, quarantine, unmatched, failed, or dismissed",
      "ear",
    )
    .option("--limit <limit>", "Rows (default 50, max 200)")
    .option("--json", "Print JSON", false)
    .action(async (options: CatalogueListOptions) => {
      const { catalogueListCommand } = await import("./commands/admin-catalogue");
      await runCatalogueList(options, catalogueListCommand);
    });

  catalogue
    .command("clear-wrong-audio")
    .description("Overrule the wrong-audio quarantine on one catalogue row (operator)")
    .argument("<trackId>", "The catalogue track id to keep")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: JsonOptions) => {
      const { clearWrongAudioCommand } = await import("./commands/admin-catalogue");
      const { cleared } = await clearWrongAudioCommand(trackId);

      if (options.json) {
        printJson({ cleared, ok: true });
        return;
      }

      console.log(
        cleared
          ? `Kept ${trackId}. Its audio re-embeds and rejoins the ranking on the next sweep.`
          : `${trackId} was not quarantined — nothing to clear.`,
      );
    });

  catalogue
    .command("requeue-anchor")
    .description("Clear rows' anchor re-ask backoff so the next tick retries them (operator)")
    .argument("<trackIds...>", "The catalogue track id(s) to requeue (up to 250)")
    .option(
      "--clear-paid",
      "Settle a reconciled pending paid receipt; keeps its spend (operator)",
      false,
    )
    .option("--json", "Print JSON", false)
    .action(async (trackIds: string[], options: JsonOptions & { clearPaid: boolean }) => {
      const { requeueAnchorCommand } = await import("./commands/admin-catalogue");
      const { paidCleared, requeued } = await requeueAnchorCommand(trackIds, options.clearPaid);

      if (options.json) {
        printJson({ ok: true, paidCleared, requeued });
        return;
      }

      console.log(
        `Re-queued ${requeued} of ${trackIds.length} row(s) — the next anchor tick picks them up at their real priority.`,
      );
      if (options.clearPaid) {
        console.log(
          `Settled ${paidCleared} pending paid receipt(s); recorded spend remains charged.`,
        );
      }
    });

  const spotifyBudget = catalogue
    .command("spotify-consumer-budget")
    .description("Read or set Spotify daily call budgets by consumer");
  const showSpotifyConsumerBudget = async (options: JsonOptions) => {
    const { spotifyConsumerBudgetCommand } = await import("./commands/admin-catalogue");
    const state = await spotifyConsumerBudgetCommand();
    if (options.json || spotifyBudget.opts().json) {
      printJson({
        consumerBudgets: state.consumerBudgets,
        ok: true,
        spotifyDailyCalls: state.spotifyDailyCalls,
      });
      return;
    }
    for (const [consumer, budget] of Object.entries(state.consumerBudgets)) {
      console.log(
        `SPOTIFY BUDGET ${consumer} — ${budget.callsSpent}/${budget.dailyBudget} calls today`,
      );
    }
  };
  spotifyBudget.option("--json", "Print JSON", false).action(showSpotifyConsumerBudget);
  spotifyBudget
    .command("get")
    .option("--json", "Print JSON", false)
    .action(showSpotifyConsumerBudget);
  spotifyBudget
    .command("set")
    .requiredOption("--consumer <consumer>", "anchor | artist_images | public_search")
    .requiredOption("--calls <n>", "Daily Spotify calls allowed for this consumer")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions & { calls: string; consumer: string }) => {
      if (!["anchor", "artist_images", "public_search"].includes(options.consumer)) {
        throw new Error("--consumer must be anchor, artist_images, or public_search");
      }
      const calls = Number(options.calls);
      if (!Number.isSafeInteger(calls) || calls < 0 || calls > 1_000_000) {
        throw new Error("--calls must be an integer from 0 to 1000000");
      }
      const { setSpotifyConsumerBudgetCommand } = await import("./commands/admin-catalogue");
      await setSpotifyConsumerBudgetCommand(
        options.consumer as "anchor" | "artist_images" | "public_search",
        calls,
      );
      if (options.json || spotifyBudget.opts().json) {
        printJson({ calls, consumer: options.consumer, ok: true });
        return;
      }
      console.log(`SPOTIFY BUDGET ${options.consumer} — ${calls} calls per day`);
    });

  catalogue
    .command("anchor-breaker")
    .description("Why the anchor rungs are quiet: the throttle breaker, and which rungs are armed")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions) => {
      const { anchorBreakerCommand } = await import("./commands/admin-catalogue");
      const state = await anchorBreakerCommand();

      if (options.json) {
        printJson({ ...state, ok: true });
        return;
      }

      const minutes = Math.ceil(state.cooldownRemainingMs / 60_000);

      console.log(
        state.tripped
          ? `BREAKER TRIPPED — ${state.reason ?? "unknown"}, ~${minutes}m left (${state.throttlesInWindow} throttle(s) in window)`
          : `BREAKER CLEAR — ${state.throttlesInWindow} throttle(s) in window`,
      );
      console.log(
        `RUNGS — spotify search ${state.rungs.spotifySearchEnabled ? "ARMED" : "OFF"} · apify fallback ${
          state.rungs.apifyEnabled ? "ARMED" : "OFF"
        }`,
      );

      const budget = state.rungs.apifyBudget;

      console.log(
        `APIFY BUDGET — ${budget.rowsSent}/${budget.dailyRows} rows today · ${budget.remainingRows} left${
          budget.spent ? " · SPENT" : ""
        }`,
      );

      if (!state.rungs.spotifySearchEnabled && !state.rungs.apifyEnabled) {
        console.log(
          "No rung can conclude — ListenBrainz still runs and can win, but its miss settles nothing.",
        );
      }
    });

  const anchorApifyBudget = catalogue
    .command("anchor-apify-budget")
    .description("The paid Apify anchor rung's daily row cap, today's spend, and what is left")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions) => {
      const { anchorApifyBudgetCommand } = await import("./commands/admin-catalogue");
      printAnchorApifyBudget(await anchorApifyBudgetCommand(), options);
    });

  anchorApifyBudget
    .command("set")
    .description("Set the paid Apify anchor rung's daily row cap (operator)")
    .requiredOption("--rows <n>", "Max catalogue rows sent to the Apify actor per UTC day")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions & { rows: string }) => {
      const dailyRows = Number(options.rows);

      if (!Number.isInteger(dailyRows) || dailyRows < 0) {
        throw new Error("--rows must be a non-negative whole number of rows");
      }

      const { setAnchorApifyBudgetCommand } = await import("./commands/admin-catalogue");
      printAnchorApifyBudget(await setAnchorApifyBudgetCommand(dailyRows), options);
    });

  catalogue
    .command("requeue-isrc-recovery")
    .description("Clear Deezer-empty ISRC-recovery stamps from a window (dry-run; --apply to take)")
    .requiredOption("--since <iso>", "Inclusive lower bound on the stamp (2026-09-09)")
    .option("--apply", "Actually clear the stamps (default is a dry-run count)", false)
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions & { apply?: boolean; since: string }) => {
      const { requeueIsrcRecoveryCommand } = await import("./commands/admin-catalogue");
      const result = await requeueIsrcRecoveryCommand({
        dryRun: options.apply !== true,
        since: options.since,
      });

      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }

      console.log(
        result.dryRun
          ? `DRY RUN — ${result.matched} row(s) stamped Deezer-empty since ${options.since}. Re-run with --apply to clear them.`
          : `Cleared ${result.requeued} of ${result.matched} row(s) — the next isrc-recovery tick asks them again.`,
      );
    });

  catalogue
    .command("requeue-unmatched")
    .description("Re-queue terminal-unmatched captures after a matcher improvement (operator)")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions) => {
      const { requeueUnmatchedCommand } = await import("./commands/admin-catalogue");
      const { requeued, skippedVetoed } = await requeueUnmatchedCommand();

      if (options.json) {
        printJson({ ok: true, requeued, skippedVetoed });
        return;
      }

      console.log(
        `Re-queued ${requeued} unmatched capture(s) for the upgraded search ladder; ${skippedVetoed} stay terminal under the duration vetoes.`,
      );
    });

  catalogue
    .command("flag-wrong-audio")
    .description("Flag a finding's captured audio as the wrong recording (operator)")
    .argument("<trackId>", "The finding's track id whose capture is wrong")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: JsonOptions) => {
      const { flagWrongAudioCommand } = await import("./commands/admin-catalogue");
      const { flagged } = await flagWrongAudioCommand(trackId);

      if (options.json) {
        printJson({ flagged, ok: true });
        return;
      }

      console.log(
        flagged
          ? `Flagged ${trackId}. Its vector is out of the ranking and a fresh capture is queued (the bad bytes are hash-rejected).`
          : `${trackId} is not a captured finding — nothing to flag.`,
      );
    });

  catalogue
    .command("force-capture")
    .description(
      "Overrule the duplicate veto on one catalogue row so it can be captured (operator)",
    )
    .argument("<trackId>", "The catalogue track id to capture anyway")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: JsonOptions) => {
      const { forceCaptureCommand } = await import("./commands/admin-catalogue");
      const { forced } = await forceCaptureCommand(trackId);

      if (options.json) {
        printJson({ forced, ok: true });
        return;
      }

      console.log(
        forced
          ? `Forced ${trackId}. The duplicate veto is lifted; it re-ranks onto the capture ladder and the next open-budget tick buys it.`
          : `${trackId} was not vetoed as a duplicate — nothing to force.`,
      );
    });

  catalogue
    .command("verify")
    .description("Capture verification: the unverified worklist (--queue), or record one verdict")
    .argument("[trackId]", "The track whose capture verdict to record (omit with --queue)")
    .option("--queue", "List captured rows not yet verified against their preview", false)
    .option("--verdict <verdict>", "The fingerprint verdict: match | mismatch | no-preview")
    .option("--limit <limit>", "Worklist rows (default 50, max 200)")
    .option("--json", "Print JSON", false)
    .action(
      async (
        trackId: string | undefined,
        options: JsonOptions & { limit?: string; queue?: boolean; verdict?: string },
      ) => {
        const { listUnverifiedCapturesCommand, verifyCaptureCommand } =
          await import("./commands/admin-catalogue");

        if (options.queue) {
          const { tracks } = await listUnverifiedCapturesCommand(
            options.limit ? { limit: options.limit } : {},
          );

          if (options.json) {
            printJson({ ok: true, tracks });
            return;
          }

          if (tracks.length === 0) {
            console.log("Every capture is verified. Nothing to check.");
            return;
          }

          for (const track of tracks) {
            console.log(
              `${track.logId ?? `${track.trackId} · catalogue`} — ${track.artists.join(", ")} — ${track.title}`,
            );
          }
          return;
        }

        if (!trackId) {
          throw new Error("Pass a trackId with --verdict, or --queue for the worklist.");
        }

        const verdict = options.verdict;

        if (verdict !== "match" && verdict !== "mismatch" && verdict !== "no-preview") {
          throw new Error("--verdict must be match, mismatch, or no-preview.");
        }

        const { action } = await verifyCaptureCommand(trackId, verdict);

        if (options.json) {
          printJson({ action, ok: true });
          return;
        }

        console.log(`Recorded. ${trackId} → ${action}.`);
      },
    );

  catalogue
    .command("certify")
    .description("Certify an existing catalogue track in place — mint its finding (operator)")
    .argument("<trackId>", "The catalogue track id to log")
    .option("--note <note>", "An optional editorial note to mint onto the finding")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: { json?: boolean; note?: string }) => {
      const { certifyTrackCommand } = await import("./commands/admin-catalogue");
      const { logId } = await certifyTrackCommand(trackId, options.note);

      if (options.json) {
        printJson({ logId, ok: true });
        return;
      }

      console.log(`Logged ${trackId} — ${logId}. Enrichment is running; finish it in the admin.`);
    });

  catalogue
    .command("dismiss")
    .description(
      "Take a catalogue track out of the ranking + capture ladder — 'not for me' (operator)",
    )
    .argument("<trackId>", "The catalogue track id to dismiss")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: JsonOptions) => {
      const { setTrackDismissedCommand } = await import("./commands/admin-catalogue");
      const { changed } = await setTrackDismissedCommand(trackId, true);

      if (options.json) {
        printJson({ changed, ok: true });
        return;
      }

      console.log(
        changed
          ? `Dismissed ${trackId}. It leaves the ranking and the capture ladder; restore it any time.`
          : `${trackId} was not a live catalogue row — nothing dismissed.`,
      );
    });

  catalogue
    .command("restore")
    .description("Put a dismissed catalogue track back into the ranking (operator)")
    .argument("<trackId>", "The catalogue track id to restore")
    .option("--json", "Print JSON", false)
    .action(async (trackId: string, options: JsonOptions) => {
      const { setTrackDismissedCommand } = await import("./commands/admin-catalogue");
      const { changed } = await setTrackDismissedCommand(trackId, false);

      if (options.json) {
        printJson({ changed, ok: true });
        return;
      }

      console.log(
        changed
          ? `Restored ${trackId}. It re-enters the ranking on the next sweep.`
          : `${trackId} was not dismissed — nothing to restore.`,
      );
    });

  catalogue
    .command("crawl")
    .description("Run one bounded, resumable pass of the catalogue crawler")
    .option("--dry-run", "Report the seed plan and write nothing at all", false)
    .option("--limit <limit>", "Frontier nodes to expand this pass", "10")
    .option("--max-hop <maxHop>", "Graph distance from a seed label (0-3)", "2")
    .addOption(new Option("--phase-file <path>").hideHelp())
    .option("--json", "Print JSON", false)
    .action(async (options: CrawlOptions) => {
      const { crawlCatalogueCommand, crawlCataloguePhaseCommand } =
        await import("./commands/admin-catalogue");
      if (options.phaseFile) {
        if (options.dryRun) {
          throw new Error("--phase-file cannot be combined with --dry-run");
        }
        const body: unknown = JSON.parse(readFileSync(options.phaseFile, "utf8"));
        const result = await crawlCataloguePhaseCommand<unknown>(body);
        printJson(result);
        return;
      }
      await runCrawlCatalogue(options, crawlCatalogueCommand);
    });

  catalogue
    .command("commit-nodes")
    .description("Commit one claim's fetched crawl nodes in a single admitted phase")
    .requiredOption("--file <path>", "JSON file holding the batch body ({ items: [...] })")
    .option("--json", "Print JSON", false)
    .action(async (options: { file: string }) => {
      const { commitCrawlNodesCommand } = await import("./commands/admin-catalogue");
      const body: unknown = JSON.parse(readFileSync(options.file, "utf8"));

      printJson(await commitCrawlNodesCommand<unknown>(body));
    });

  catalogue
    .command("status")
    .description("The crawl frontier's state, the catalogue's size, and the seed set")
    .option("--json", "Print JSON", false)
    .action(async (options: JsonOptions) => {
      const { crawlStatusCommand } = await import("./commands/admin-catalogue");
      await runCrawlStatus(options, crawlStatusCommand);
    });
}

async function runCrawlCatalogue(
  options: CrawlOptions,
  crawlCatalogueCommand: typeof import("./commands/admin-catalogue").crawlCatalogueCommand,
): Promise<void> {
  const limit = parseListLimit(options.limit);
  const maxHop = Number.parseInt(options.maxHop ?? "2", 10);
  const result = await crawlCatalogueCommand(
    limit,
    Number.isInteger(maxHop) && maxHop >= 0 ? maxHop : 2,
    options.dryRun,
  );

  if (options.json) {
    printJson(result);
  } else if (result.dryRun) {
    console.log(
      `Dry run: would seed ${result.seeded} enabled label(s); ${result.frontierPending} node(s) pending. Nothing written.`,
    );
  } else {
    console.log(
      `Expanded ${result.expanded} node(s) at hop ≤ ${result.maxHop}: ` +
        `${result.tracksFound} track(s) found, ${result.tracksWritten} written, ${result.tracksSkipped} already held.`,
    );
    console.log(
      `  +${result.seeded} seed(s), +${result.nodesEnqueued} node(s) enqueued, ${result.frontierPending} pending, ${result.failed} failed.`,
    );

    if (result.seedsRearmed > 0) {
      console.log(
        `  Re-armed ${result.seedsRearmed} enabled seed label(s) to re-check for new releases.`,
      );
    }

    if (result.labelsDiscovered.length > 0) {
      console.log(
        `  New labels to rule on: ${result.labelsDiscovered.join(", ")} (they are NOT crawled until enabled).`,
      );
    }

    if (result.rateLimited) {
      console.log("  MusicBrainz throttled the pass. Stopped clean; the next tick resumes.");
    }
  }

  if (result.rateLimited) {
    process.exitCode = 1;
  }
}

async function runCrawlStatus(
  options: JsonOptions,
  crawlStatusCommand: typeof import("./commands/admin-catalogue").crawlStatusCommand,
): Promise<void> {
  const result = await crawlStatusCommand();

  if (options.json) {
    printJson(result);

    return;
  }

  const { frontier, frontierByKind } = result;

  console.log(
    `Catalogue: ${result.catalogueTracks} uncertified track(s); ${result.anchorsPending} awaiting a Spotify anchor.`,
  );

  console.log(
    `Frontier: ${frontier.pending} pending, ${frontier.done} done, ${frontier.failed} failed, ${frontier.skipped} skipped` +
      ` (${frontierByKind.label} label, ${frontierByKind.artist} artist, ${frontierByKind.release} release).`,
  );
  console.log(`Ready to write: ${result.storablePending} storable release node(s) claimable now.`);
  console.log(
    `Held by the storage gate: ${result.unstorablePending} claimable release node(s) — ${result.undecidedLabelsQueued} undecided label(s) hold queued work.`,
  );
  console.log(
    `Seeds (${result.seedLabels.length}): ${result.seedLabels.join(", ") || "none enabled"}.`,
  );
  console.log(`Awaiting your ruling: ${result.labelsUndecided} label(s).`);
}

function printAnchorApifyBudget(
  state: import("./commands/admin-catalogue").AnchorApifyBudgetState,
  options: { json: boolean },
): void {
  if (options.json) {
    printJson({ ...state, ok: true });
    return;
  }

  console.log(
    state.spent
      ? `APIFY ROWS SPENT for ${state.day} — the paid anchor rung sends nothing more today.`
      : `APIFY ROWS OPEN for ${state.day} — the paid anchor rung may still be sent rows.`,
  );
  console.log(`  Today:   ${state.rowsSent} of ${state.dailyRows} row(s)`);
  console.log(`  Left:    ${state.remainingRows} row(s)`);
}

async function runCatalogueRank(
  options: CatalogueRankOptions,
  catalogueRankCommand: typeof import("./commands/admin-catalogue").catalogueRankCommand,
): Promise<void> {
  const { summary, telescope } = await catalogueRankCommand({
    countRemaining: !options.json,
    limit: options.limit,
  });

  if (options.json) {
    printJson({ ok: true, summary, telescope });
    return;
  }

  const quarantine =
    summary.quarantined > 0 ? ` Quarantined ${summary.quarantined} as wrong audio.` : "";
  const deduped =
    summary.catalogueDuplicates > 0
      ? ` Marked ${summary.catalogueDuplicates} as catalogue duplicates.`
      : "";

  console.log(
    `Ranked ${summary.scored} against ${summary.embeddedFindings} embedded findings; prioritized ${summary.prioritized} for capture.${quarantine}${deduped} ${summary.remaining} still stale.`,
  );

  if (telescope) {
    console.log(
      telescope.ok
        ? `Telescope: ${telescope.size} aboard${telescope.changed ? " (updated)" : ""}.`
        : `Telescope: sync failed — ${telescope.reason}`,
    );
  }
}

export function unmatchedRowLine(track: {
  artists: string[];
  captureStatus: null | string;
  sourceAudioAttemptedAt?: null | string;
  title: string;
}): string {
  const identity = `${track.artists.join(", ")} — ${track.title}`;
  const attempted = track.sourceAudioAttemptedAt
    ? `last tried ${track.sourceAudioAttemptedAt}`
    : "never tried";

  return `${track.captureStatus ?? "unmatched"}  ${identity.padEnd(52)} ${attempted}`;
}

async function runCatalogueList(
  options: CatalogueListOptions,
  catalogueListCommand: typeof import("./commands/admin-catalogue").catalogueListCommand,
): Promise<void> {
  const { summary, tracks } = await catalogueListCommand({
    lens: options.lens,
    limit: options.limit,
  });

  if (options.json) {
    printJson({ ok: true, summary, tracks });
    return;
  }

  if (tracks.length === 0) {
    console.log(
      options.lens === "quarantine" ? "No wrong-audio captures." : "Nothing out there yet.",
    );
    return;
  }

  for (const track of tracks) {
    const identity = `${track.artists.join(", ")} — ${track.title}`;

    if (options.lens === "quarantine") {
      const collided = track.nearestFinding;
      const why = collided
        ? `its audio came back as ${collided.logId ? `${collided.logId} ` : ""}${collided.artists.join(", ")} — ${collided.title}`
        : "its audio matched a track already in the archive";

      console.log(`wrong-audio  ${identity.padEnd(52)} ${why}`);
      continue;
    }

    if (options.lens === "unmatched") {
      console.log(unmatchedRowLine(track));
      continue;
    }

    const dup = track.duplicateOf;
    const dupWhy = dup
      ? `already in the archive — ${dup.logId ? `${dup.logId} ` : ""}${dup.artists.join(", ")} — ${dup.title}`
      : null;

    if (options.lens === "capture") {
      const reason = track.captureReason;
      const why =
        dupWhy ??
        (reason?.kind === "artist"
          ? `${reason.name} is already in the archive`
          : reason?.kind === "label"
            ? `${reason.name} already carries a finding`
            : reason?.kind === "seed-label"
              ? `${reason.name} is a label the crawler digs from`
              : reason?.kind === "skipped-label"
                ? `${reason.name} is not your lane — ranked last, kept anyway`
                : reason?.kind === "unauthorized"
                  ? "no artist here has earned the spend yet — held back, kept anyway"
                  : "nothing ties it to the archive yet");

      console.log(`${String(track.capturePriority ?? 0)}  ${identity.padEnd(52)} ${why}`);
      continue;
    }

    const match = track.nearestFinding;
    const score = track.nearestFindingScore?.toFixed(2) ?? "—";
    const why =
      dupWhy ??
      (match
        ? `closest to ${match.logId ? `${match.logId} ` : ""}${match.artists.join(", ")} — ${match.title}`
        : "nothing to compare it to yet");

    console.log(`${score}  ${identity.padEnd(52)} ${why}`);
  }
}
