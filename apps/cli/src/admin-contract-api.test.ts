import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realApi from "./api";

type Call = { args: unknown[]; transport: string };

const calls: Call[] = [];

function recorder(transport: string) {
  return async (...args: unknown[]) => {
    calls.push({ args, transport });
    return { ok: true };
  };
}

await mock.module("./api", () => ({
  ...realApi,
  adminApiDelete: recorder("adminApiDelete"),
  adminApiGet: recorder("adminApiGet"),
  adminApiPatch: recorder("adminApiPatch"),
  adminApiPost: recorder("adminApiPost"),
  adminApiPut: recorder("adminApiPut"),
  adminRequest: recorder("adminRequest"),
}));

const { adminContractRequest } = await import("./admin-contract-api");

type Input<Operation extends Parameters<typeof adminContractRequest>[0]> = Parameters<
  typeof adminContractRequest<Operation>
>[1];

beforeEach(() => {
  calls.length = 0;
});

describe("adminContractRequest path building", () => {
  test("percent-encodes a path parameter and drops it from the body", async () => {
    await adminContractRequest("replace_recording_cues", {
      cues: [],
      recordingId: "set/one two",
    } as Input<"replace_recording_cues">);

    expect(calls).toEqual([
      {
        args: ["/api/v1/admin/recordings/set%2Fone%20two/cues", { cues: [] }],
        transport: "adminApiPut",
      },
    ]);
  });

  test("leaves the social platform segment unencoded while still encoding the track id", async () => {
    await adminContractRequest("update_track_social", {
      platform: "youtube",
      status: "published",
      trackId: "a b",
      url: "https://example.com/v",
    } as Input<"update_track_social">);

    expect(calls).toEqual([
      {
        args: [
          "/api/v1/admin/tracks/a%20b/social/youtube",
          { status: "published", url: "https://example.com/v" },
        ],
        transport: "adminApiPatch",
      },
    ]);
  });

  test("refuses a path parameter that is not a string before any request leaves", async () => {
    const failure = await adminContractRequest("remove_artist_rule", {
      id: 7,
    } as unknown as Input<"remove_artist_rule">).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TypeError);
    expect(calls).toEqual([]);
  });
});

describe("adminContractRequest transports", () => {
  test("moves GET input into the query string and skips undefined values", async () => {
    await adminContractRequest("list_unverified_captures", { count: "true", limit: 5 });
    await adminContractRequest("list_unverified_captures", {
      limit: undefined,
    } as Input<"list_unverified_captures">);

    expect(calls).toEqual([
      {
        args: ["/api/v1/admin/catalogue/captures/unverified?count=true&limit=5"],
        transport: "adminApiGet",
      },
      { args: ["/api/v1/admin/catalogue/captures/unverified?"], transport: "adminApiGet" },
    ]);
  });

  test("drops an empty query from every other GET", async () => {
    await adminContractRequest("list_labels_admin", {} as Input<"list_labels_admin">);

    expect(calls).toEqual([{ args: ["/api/v1/admin/labels"], transport: "adminApiGet" }]);
  });

  test("routes the attention and resolution ops through the raw admin request", async () => {
    await adminContractRequest("get_attention", {} as Input<"get_attention">);
    await adminContractRequest("resolve_artist", { artistId: "a1" } as Input<"resolve_artist">);

    expect(calls).toEqual([
      { args: ["/api/v1/admin/attention"], transport: "adminRequest" },
      { args: ["/api/v1/admin/artists/a1/resolve", "POST"], transport: "adminRequest" },
    ]);
  });

  test("splits a detailed POST into its query string and JSON body", async () => {
    await adminContractRequest("crawl_catalogue", {
      body: { limit: 3 },
      query: { dryRun: true },
    } as unknown as Input<"crawl_catalogue">);
    await adminContractRequest("crawl_catalogue", {} as Input<"crawl_catalogue">);

    expect(calls).toEqual([
      {
        args: ["/api/v1/admin/catalogue/crawl?dryRun=true", { limit: 3 }],
        transport: "adminApiPost",
      },
      { args: ["/api/v1/admin/catalogue/crawl"], transport: "adminApiPost" },
    ]);
  });

  test("sends a bodyless POST with no body at all", async () => {
    await adminContractRequest("approve_submission", {
      submissionId: "s1",
    } as Input<"approve_submission">);

    expect(calls).toEqual([
      { args: ["/api/v1/admin/submissions/s1/approve"], transport: "adminApiPost" },
    ]);
  });

  test("keeps the path parameter in the body for the artifact consumer ops that need it", async () => {
    await adminContractRequest("activate_artifact_consumer", {
      consumerId: "c1",
    } as Input<"activate_artifact_consumer">);

    expect(calls).toEqual([
      {
        args: ["/api/v1/admin/artifacts/consumers/c1/activate", { consumerId: "c1" }],
        transport: "adminApiPost",
      },
    ]);
  });

  test("posts only the nested body of a label triage record", async () => {
    await adminContractRequest("record_label_triage", {
      body: { verdict: "dnb" },
      slug: "lane",
    } as unknown as Input<"record_label_triage">);

    expect(calls).toEqual([
      { args: ["/api/v1/admin/labels/lane/triage", { verdict: "dnb" }], transport: "adminApiPost" },
    ]);
  });

  test("sends a DELETE without a body", async () => {
    await adminContractRequest("remove_artist_rule", { id: "r 1" } as Input<"remove_artist_rule">);

    expect(calls).toEqual([
      { args: ["/api/v1/admin/artist-rules/r%201"], transport: "adminApiDelete" },
    ]);
  });
});
