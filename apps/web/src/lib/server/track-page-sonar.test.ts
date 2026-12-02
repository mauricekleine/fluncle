import { type Client } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EMBEDDING_DIMS, readEmbeddingBlob } from "./embedding";
import { LONG_FORM_MS } from "../catalogue-eligibility";
import {
  createIntegrationDb,
  seedCatalogueTrack,
  seedEmbedding,
  seedTrack,
} from "./integration-db";
import { type SonarFilter, type SonarMatch } from "./sonar";

const isSonarTrackEnabled = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const searchSonar = vi.hoisted(() => vi.fn());

vi.mock("./sonar-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sonar-config")>()),
  isSonarTrackEnabled,
}));

vi.mock("./sonar", () => ({ searchSonar }));

let db: Client;

vi.mock("./db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db")>();

  return { ...actual, getDb: () => Promise.resolve(db) };
});

import { listSonicNeighbours } from "./track-page";

type SonarRequest = {
  excludeIds?: string[];
  filter?: SonarFilter;
  probes: number[][];
  topK: number;
};

function unit(values: number[]): number[] {
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));

  return values.map((value) => value / norm);
}

function vector(cosine: number): number[] {
  const values = Array.from<number>({ length: EMBEDDING_DIMS }).fill(0);
  values[0] = cosine;
  values[1] = Math.sqrt(1 - cosine * cosine);

  return values;
}

function cosine(left: number[], right: number[]): number {
  const a = unit(left);
  const b = unit(right);

  return a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
}

async function referenceSonar(request: SonarRequest): Promise<SonarMatch[]> {
  const result = await db.execute(
    `select tracks.track_id, tracks.bpm, tracks.duration_ms, tracks.dismissed_at, tracks.duplicate_of_track_id,
       findings.track_id as finding_track_id,
       track_embeddings.embedding_blob
     from tracks
     join track_embeddings on track_embeddings.track_id = tracks.track_id
     left join findings on findings.track_id = tracks.track_id`,
  );
  const excluded = new Set(request.excludeIds ?? []);
  const matches: SonarMatch[] = [];

  for (const row of result.rows) {
    const id = typeof row.track_id === "string" ? row.track_id : "";
    const embedding = readEmbeddingBlob(row.embedding_blob);
    const bpm = row.bpm === null ? undefined : Number(row.bpm);
    const filter = request.filter;

    if (
      !embedding ||
      excluded.has(id) ||
      (filter?.dismissed !== undefined && (row.dismissed_at !== null) !== filter.dismissed) ||
      (filter?.is_duplicate !== undefined &&
        (row.duplicate_of_track_id !== null) !== filter.is_duplicate) ||
      (filter?.has_finding !== undefined &&
        (row.finding_track_id !== null) !== filter.has_finding) ||
      (filter?.duration_ms_max !== undefined &&
        Number(row.duration_ms) >= filter.duration_ms_max) ||
      (filter?.bpm_min !== undefined && (bpm === undefined || bpm < filter.bpm_min)) ||
      (filter?.bpm_max !== undefined && (bpm === undefined || bpm > filter.bpm_max))
    ) {
      continue;
    }

    matches.push({
      id,
      score: Math.max(...request.probes.map((probe) => cosine(probe, embedding))),
    });
  }

  return matches
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, request.topK);
}

async function seed(trackId: string, bpm: number, embedding: number[]): Promise<void> {
  await seedCatalogueTrack(db, { trackId });
  await seedEmbedding(db, trackId, embedding);
  await db.execute({ args: [bpm, trackId], sql: "update tracks set bpm = ? where track_id = ?" });
}

beforeEach(async () => {
  db = await createIntegrationDb();
  isSonarTrackEnabled.mockReset();
  searchSonar.mockReset();

  await seed("target", 174, vector(1));
  await seed("tempo-near", 176, vector(0.9));
  await seed("tempo-next", 170, vector(0.8));
  await seed("half-time-closer", 87, vector(0.99));
});

describe("listSonicNeighbours — the /track sonar route", () => {
  it("keeps a long finding and hides a long catalogue neighbour", async () => {
    await seed("long-catalogue", 173, vector(0.999));
    await seedTrack(db, {
      artists: ["Finding Artist"],
      logId: "700.1.0A",
      title: "Long Finding",
      trackId: "long-finding",
    });
    await seedEmbedding(db, "long-finding", vector(0.998));
    await db.execute({
      args: [173, LONG_FORM_MS, "long-finding", "long-catalogue"],
      sql: `update tracks set bpm = ?, duration_ms = ? where track_id in (?, ?)`,
    });

    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockImplementation(referenceSonar);

    const neighbours = await listSonicNeighbours("target", 4);

    expect(neighbours.map((row) => row.trackId)).toContain("long-finding");
    expect(neighbours.map((row) => row.trackId)).not.toContain("long-catalogue");
  });

  it("backfills past a spoken-word catalogue hit so the sonar page matches the bounded Turso page", async () => {
    await seed("spoken-closest", 174, vector(0.95));
    await db.execute(
      `update tracks set title = 'Undertow (Commentary)' where track_id = 'spoken-closest'`,
    );

    isSonarTrackEnabled.mockResolvedValue(false);
    const turso = await listSonicNeighbours("target", 2, { allowBoundedSql: true });

    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockImplementation(referenceSonar);
    const sonar = await listSonicNeighbours("target", 2);

    expect(turso.map((row) => row.trackId)).toEqual(["tempo-near", "tempo-next"]);
    expect(sonar.map((row) => row.trackId)).toEqual(turso.map((row) => row.trackId));
  });

  it("returns no optional band before a database read when the flag is off", async () => {
    isSonarTrackEnabled.mockResolvedValue(false);
    const execute = vi.spyOn(db, "execute");

    await expect(listSonicNeighbours("target", 2)).resolves.toEqual([]);

    expect(execute).not.toHaveBeenCalled();
    expect(searchSonar).not.toHaveBeenCalled();
  });

  it("returns the same ids in the same order through sonar and the bounded Turso path", async () => {
    isSonarTrackEnabled.mockResolvedValue(false);
    const turso = await listSonicNeighbours("target", 2, { allowBoundedSql: true });

    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockImplementation(referenceSonar);
    const sonar = await listSonicNeighbours("target", 2);

    expect(sonar.map((row) => row.trackId)).toEqual(turso.map((row) => row.trackId));
    expect(sonar.map((row) => row.trackId)).toEqual(["tempo-near", "tempo-next"]);
    expect(searchSonar).toHaveBeenCalledTimes(2);
    expect(searchSonar).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: {
          bpm_max: 174 * 1.08,
          bpm_min: 174 * 0.92,
          dismissed: false,
          duration_ms_max: LONG_FORM_MS,
          has_finding: false,
          is_duplicate: false,
        },
      }),
    );
  });

  it("drops a ranked id that no longer hydrates instead of inventing a neighbour", async () => {
    isSonarTrackEnabled.mockResolvedValue(true);
    searchSonar.mockResolvedValue([
      { id: "deleted-after-refresh", score: 0.99 },
      { id: "tempo-near", score: 0.9 },
    ]);

    const neighbours = await listSonicNeighbours("target", 2);

    expect(neighbours.map((row) => row.trackId)).toEqual(["tempo-near"]);
  });

  it.each([null, []])(
    "returns no optional band without a vector fallback when Sonar returns %j",
    async (sonarResult) => {
      isSonarTrackEnabled.mockResolvedValue(true);
      searchSonar.mockResolvedValue(sonarResult);
      const execute = vi.spyOn(db, "execute");

      const neighbours = await listSonicNeighbours("target", 2);

      expect(neighbours).toEqual([]);
      expect(
        execute.mock.calls.some(([query]) =>
          typeof query === "object" && query
            ? (query as { sql?: string }).sql?.includes("vector_distance_cos")
            : false,
        ),
      ).toBe(false);
    },
  );
});
