import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client } from "@libsql/client";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "../../src/lib/server/database-request-scope";
import { EMBEDDING_DIMS } from "../../src/lib/server/embedding";
import { createIntegrationDb } from "../../src/lib/server/integration-db";
import { listRecommendations, MAX_REC_SEEDS } from "../../src/lib/server/recommendations";
import { rankTracksByVector } from "../../src/lib/server/search";
import { listSonicNeighbours } from "../../src/lib/server/track-page";
import { getSimilarFindings } from "../../src/lib/server/tracks";
import {
  VECTOR_FALLBACK_CANDIDATE_LIMIT,
  VECTOR_FALLBACK_DEADLINE_MS,
} from "../../src/lib/server/vector-fallback";
import { SEED_NOW, seedScale } from "../lib/scale-seed";
import { getScaleManifest, isScaleProfile, type ScaleProfile } from "./manifest";

const WARMUP_ITERATIONS = 2;
const SAMPLE_COUNT = 10;
const TARGET = "find-0";
const USER = {
  createdAt: SEED_NOW,
  email: "vector-measure@example.com",
  emailVerified: true,
  id: "vector-measure",
  name: "Vector Measure",
};

const consumers: Record<string, () => Promise<number>> = {
  log: async () => (await getSimilarFindings(TARGET, 6, { allowBoundedSql: true })).length,
  recommendations: async () => {
    const result = await listRecommendations(USER);
    return result instanceof Response ? 0 : result.catalogue.length + result.findings.length;
  },
  "sonic-search": async () => {
    const probe = Array.from({ length: EMBEDDING_DIMS }, (_, index) => Math.sin(index + 1));
    const hits = await rankTracksByVector(probe, {}, undefined, 12, { allowBoundedSql: true });
    return hits?.length ?? 0;
  },
  "track-page": async () =>
    (await listSonicNeighbours(TARGET, undefined, { allowBoundedSql: true })).length,
};

function profileArgument(args: string[]): ScaleProfile {
  const index = args.indexOf("--profile");
  const value = index === -1 ? undefined : args[index + 1];
  if (!value || !isScaleProfile(value) || value === "4x") {
    throw new Error("--profile must be 1x or 2x");
  }
  return value;
}

async function measure(client: Client, run: () => Promise<number>) {
  const durationsMs: number[] = [];
  for (let iteration = -WARMUP_ITERATIONS; iteration < SAMPLE_COUNT; iteration += 1) {
    const startedAt = performance.now();
    const rows = await runWithDatabaseRequestScope(async () => {
      await getRequestScopedDatabaseClient("primary", async () => client as never);
      return run();
    });
    if (rows === 0) {
      throw new Error("vector fallback returned an empty result");
    }
    if (iteration >= 0) {
      durationsMs.push(performance.now() - startedAt);
    }
  }
  durationsMs.sort((left, right) => left - right);
  return {
    maxMs: durationsMs.at(-1),
    medianMs: durationsMs[Math.floor(SAMPLE_COUNT / 2)],
    minMs: durationsMs[0],
  };
}

async function main(): Promise<void> {
  const profile = profileArgument(process.argv.slice(2));
  const { counts } = getScaleManifest(profile);
  const directory = await mkdtemp(join(tmpdir(), "fluncle-vector-fallbacks-"));
  const client = await createIntegrationDb({ url: `file:${join(directory, "fixture.db")}` });

  try {
    await seedScale(client as never, {
      albums: counts.albums,
      artistSocials: 0,
      artists: counts.artists,
      findings: counts.findings,
      frontier: 0,
      labels: counts.labels,
      onProgress: () => {},
      scale: counts.tracks,
    });
    await client.batch(
      Array.from({ length: MAX_REC_SEEDS }, (_, index) => ({
        args: [SEED_NOW, `find-${index}`, USER.id],
        sql: "insert into user_rec_seeds (added_at, track_id, user_id) values (?, ?, ?)",
      })),
      "write",
    );
    const measurements: Record<string, Awaited<ReturnType<typeof measure>>> = {};
    for (const [name, run] of Object.entries(consumers)) {
      measurements[name] = await measure(client, run);
    }
    const embeddings = await client.execute("select count(*) as n from track_embeddings");
    console.log(
      JSON.stringify(
        {
          candidateLimit: VECTOR_FALLBACK_CANDIDATE_LIMIT,
          deadlineMs: VECTOR_FALLBACK_DEADLINE_MS,
          embeddings: Number(embeddings.rows[0]?.n),
          measurements,
          profile,
          samples: SAMPLE_COUNT,
          tracks: counts.tracks,
        },
        null,
        2,
      ),
    );
  } finally {
    client.close();
    await rm(directory, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  await main();
}
