import { createClient, LibsqlBatchError, LibsqlError } from "@libsql/client/http";

async function libsqlErrorFromResponse(response: Response): Promise<LibsqlError> {
  const client = createClient({
    concurrency: 1,
    fetch: async () => response,
    url: "https://example.invalid",
  });
  try {
    await client.execute("select 1");
    throw new Error("Expected the libSQL driver to reject the response");
  } catch (error) {
    if (error instanceof LibsqlError) {
      return error;
    }
    throw error;
  } finally {
    client.close();
  }
}

export function libsqlGatewayError(status: number, body = ""): Promise<LibsqlError> {
  return libsqlErrorFromResponse(new Response(body, { status }));
}

export async function libsqlStatementError(
  code: string,
  message: string,
  batch = false,
): Promise<LibsqlError> {
  const error = await libsqlErrorFromResponse(
    new Response(JSON.stringify({ code, message }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    }),
  );
  return batch
    ? new LibsqlBatchError(
        error.message,
        0,
        error.code,
        error.extendedCode,
        error.rawCode,
        error.cause instanceof Error ? error.cause : undefined,
      )
    : error;
}

export const libsqlStorageFailures = [
  ["SQLITE_IOERR", "disk I/O error", false],
  ["SQLITE_IOERR", "request interrupted because local diskless state diverged", true],
  ["SQLITE_FULL", "database or disk is full", false],
  ["SQLITE_UNKNOWN", "I/O error: disk capacity low - write is blocked", false],
  ["SQLITE_UNKNOWN", "No space left on device (os error 28)", true],
  ["BLOCKED", "database is blocked", false],
] as const;
