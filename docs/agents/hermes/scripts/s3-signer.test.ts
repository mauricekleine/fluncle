import { describe, expect, test } from "bun:test";
import { signS3Request } from "./s3-signer";

const CREDS = {
  accessKeyId: "AKIDEXAMPLE",
  region: "auto",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  service: "s3",
};

const NOW = new Date("2026-07-06T12:34:56.000Z");
const ENDPOINT = "https://acct.r2.cloudflarestorage.com";
const DUMP_URL = `${ENDPOINT}/fluncle-backups/db-backups/daily/2026-07-06/fluncle.sql.gz`;
const BODYLESS_HEADERS = "host;x-amz-content-sha256;x-amz-date";
const PUT_SIGNATURE = "768ef0e827643079ee1902db6e58d9b481719aed2b0fba403a790a5ea7f6de07";

function authorization(signedHeaders: string, signature: string): string {
  return `AWS4-HMAC-SHA256 Credential=${CREDS.accessKeyId}/20260706/auto/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function signPut(body: Uint8Array) {
  return signS3Request({
    ...CREDS,
    body,
    contentType: "application/gzip",
    method: "PUT",
    now: NOW,
    url: DUMP_URL,
  });
}

describe("signS3Request reproduces the signatures aws4fetch computed", () => {
  test("a PUT with a body and content-type, leaving Host to fetch", async () => {
    const signed = await signPut(new Uint8Array([1, 2, 3, 4, 5]));

    expect(signed.authorization).toBe(
      authorization(`content-type;${BODYLESS_HEADERS}`, PUT_SIGNATURE),
    );
    expect(signed.host).toBeUndefined();
    expect(signed["x-amz-date"]).toBe("20260706T123456Z");
    expect(signed["content-type"]).toBe("application/gzip");
  });

  test("a PUT whose body is a subarray hashes only that window", async () => {
    const storage = new Uint8Array([90, 91, 1, 2, 3, 4, 5, 92]);
    const signed = await signPut(storage.subarray(2, 7));

    expect(signed.authorization).toBe(
      authorization(`content-type;${BODYLESS_HEADERS}`, PUT_SIGNATURE),
    );
  });

  test.each([
    [
      "GET",
      "/fluncle-backups?list-type=2&prefix=db-backups/daily/",
      "cab3ee092bd5d2b4bb700936439349a988ee5825c73a3acee5294255d9e57892",
    ],
    [
      "DELETE",
      "/fluncle-backups/db-backups/daily/2026-01-01/fluncle.sql.gz",
      "c9ebafad3c2403e7e2c3071ea001522c27a91d8a3f1b0f2a11ff557966f1618c",
    ],
    [
      "HEAD",
      "/fluncle-source-audio/004.7.2I/abc%20d(1).m4a",
      "c8ac80feeebbca0b2227c9705cd633c2da973f534646e21d4548b582dd2e1f2c",
    ],
  ])("a bodyless %s of %s", async (method, path, signature) => {
    const signed = await signS3Request({
      ...CREDS,
      method,
      now: NOW,
      url: `${ENDPOINT}${path}`,
    });

    expect(signed.authorization).toBe(authorization(BODYLESS_HEADERS, signature));
  });
});
