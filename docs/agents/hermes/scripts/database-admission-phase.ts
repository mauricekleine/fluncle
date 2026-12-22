import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

export const DATABASE_ADMISSION_PHASE_YIELD_EXIT = 75;

export type DatabaseAdmissionPhaseResult =
  | Readonly<{ attempts: number; kind: "completed"; stdout: string }>
  | Readonly<{ attempts: number; kind: "yielded"; yieldReason: string | null }>;

export const ADMISSION_YIELD_REASONS: readonly string[] = [
  "authentication-failed",
  "breaker-open",
  "containment-unavailable",
  "coordinator-unavailable",
  "database-busy",
  "database-health",
  "direct-read-latency",
  "gateway-transport",
  "heartbeat-deadline",
  "invalid-grant",
  "public-latency",
  "queue",
  "write-latency",
];

export function parseAdmissionYieldReason(stderr: string): string | null {
  let reason: string | null = null;

  for (const line of stderr.split("\n")) {
    if (!line.includes('"event":"database.admission.runner"')) {
      continue;
    }

    const match = /"yield_reason":"([^"]*)"/.exec(line);
    const word = match?.[1];

    if (word !== undefined && ADMISSION_YIELD_REASONS.includes(word)) {
      reason = word;
    }
  }

  return reason;
}

export type ApiFailure = Readonly<{ code: string; status: number | null }>;

export function parseApiFailure(text: string): ApiFailure | undefined {
  const code = /(?:^|[{,\s\\])"?code\\?"?\s*:\s*\\?"([a-z][a-z0-9_]{1,63})\\?"/.exec(text)?.[1];
  if (code === undefined) {
    return undefined;
  }
  const status = /\bfailed \((\d{3})\)/.exec(text)?.[1];
  return { code, status: status === undefined ? null : Number(status) };
}

const GENERIC_API_CODE = "error";
const CAUSE_MAX_LENGTH = 200;
const CAUSE_TAIL_LENGTH = 65_536;
const CAUSE_LINE_LENGTH = 2_000;
const CAUSE_TAIL_LINES = 5;
const STDERR_NOISE = /^(?:at\s|\d+\s*\||\^+$|Bun v\d|[\s\]{}(),;]*$)/;

function redactOpaqueRun(run: string): string {
  if (run.startsWith("/")) {
    return run.split("/").map(redactOpaqueSegment).join("/");
  }
  return redactOpaqueSegment(run);
}

function redactOpaqueSegment(segment: string): string {
  const opaque =
    segment.length >= 24 &&
    (/\d/.test(segment) || (/[a-z]/.test(segment) && /[A-Z]/.test(segment)));
  return opaque ? "[redacted]" : segment;
}

function redactCause(line: string): string {
  return line
    .replace(
      /\b((?:proxy-)?authorization|(?:set-)?cookie|x-[a-z-]*(?:key|secret|signature|token)[a-z-]*)\b\\?["']?\s*[:=].*/gi,
      "$1: [redacted]",
    )
    .replace(/\b(basic|bearer)\s+[^\s"',]+/gi, "$1 [redacted]")
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]*@/gi, "$1")
    .replace(/\?[^\s"'<>()]*=[^\s"'<>()]*/g, "")
    .replace(
      /\b([\w-]*(?:api[_-]?key|credential|envelope|passw(?:or)?d|secret|signature|token)[\w-]*)\\?["']?\s*[:=]\s*\\?(?:"[^"]*|'[^']*|[^\s"',}]+)/gi,
      "$1=[redacted]",
    )
    .replace(/[\w+/=.-]{24,}/g, redactOpaqueRun);
}

function phaseFailureCause(stderr: string): { apiFailure?: ApiFailure; cause?: string } {
  const lines = stripVTControlCharacters(stderr.slice(-CAUSE_TAIL_LENGTH))
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(
      (line) => !STDERR_NOISE.test(line) && !line.includes('"event":"database.admission.runner"'),
    )
    .slice(-CAUSE_TAIL_LINES)
    .map((line) => line.slice(0, CAUSE_LINE_LENGTH));

  const apiFailure = lines
    .map(parseApiFailure)
    .findLast((failure) => failure !== undefined && failure.code !== GENERIC_API_CODE);
  if (apiFailure !== undefined) {
    const status = apiFailure.status === null ? "" : ` (${apiFailure.status})`;
    return { apiFailure, cause: `${redactOpaqueSegment(apiFailure.code)}${status}` };
  }

  const line = lines.findLast((candidate) => !candidate.startsWith("code:"));
  if (line === undefined) {
    return {};
  }
  return { cause: redactCause(line).replace(/\s+/g, " ").trim().slice(0, CAUSE_MAX_LENGTH) };
}

export class DatabaseAdmissionPhaseError extends Error {
  readonly apiFailure: ApiFailure | undefined;

  constructor(status: number | null, stderr: string) {
    const { apiFailure, cause } = phaseFailureCause(stderr);
    super(
      `database admission phase exited ${status ?? "without a status"}${cause ? `: ${cause}` : ""}`,
    );
    this.name = "DatabaseAdmissionPhaseError";
    this.apiFailure = apiFailure;
  }
}

let lastYieldReason: string | null = null;
type DatabaseAdmissionPhaseInput = Readonly<{
  command: readonly string[];
  owner: string;
  phase?: string;
  signal?: AbortSignal;

  yieldRetries: 0 | 1;
}>;

function phaseRunner(): string {
  return (
    process.env.DATABASE_ADMISSION_RUNNER ??
    join(import.meta.dirname, "database-admission-runner.sh")
  );
}

function phaseRunnerArguments(input: DatabaseAdmissionPhaseInput): string[] {
  return [
    phaseRunner(),
    "phase",
    input.owner,
    ...(input.phase === undefined ? [] : ["--phase", input.phase]),
    "--",
    ...input.command,
  ];
}

export function runDatabaseAdmissionPhase(
  input: DatabaseAdmissionPhaseInput,
): DatabaseAdmissionPhaseResult {
  if (input.command.length === 0) {
    throw new Error("database admission phase command is empty");
  }

  const maximumAttempts = input.yieldRetries + 1;

  lastYieldReason = null;

  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    const result = spawnSync("bash", phaseRunnerArguments(input), {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });

    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
    if (result.error) {
      throw new Error(`failed to spawn database admission runner: ${result.error.message}`);
    }
    if (result.status === DATABASE_ADMISSION_PHASE_YIELD_EXIT) {
      lastYieldReason = parseAdmissionYieldReason(result.stderr ?? "");

      if (attempt < maximumAttempts) {
        continue;
      }

      return { attempts: attempt, kind: "yielded", yieldReason: lastYieldReason };
    }
    if (result.status !== 0) {
      throw new DatabaseAdmissionPhaseError(result.status, result.stderr ?? "");
    }

    return { attempts: attempt, kind: "completed", stdout: result.stdout ?? "" };
  }

  return { attempts: maximumAttempts, kind: "yielded", yieldReason: lastYieldReason };
}

export async function runDatabaseAdmissionPhaseAsync(
  input: DatabaseAdmissionPhaseInput,
): Promise<DatabaseAdmissionPhaseResult> {
  if (input.command.length === 0) {
    throw new Error("database admission phase command is empty");
  }

  const maximumAttempts = input.yieldRetries + 1;
  lastYieldReason = null;

  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    if (input.signal?.aborted) {
      throw new Error("database admission phase aborted before it started");
    }
    const result = await new Promise<{ status: number | null; stderr: string; stdout: string }>(
      (resolve, reject) => {
        const child = spawn("bash", phaseRunnerArguments(input), {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const abort = () => child.kill("SIGTERM");
        input.signal?.addEventListener("abort", abort, { once: true });
        const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
        const forwardSignal = (signal: NodeJS.Signals) => child.kill(signal);
        const listeners = signals.map((signal) => {
          const listener = () => forwardSignal(signal);
          process.on(signal, listener);
          return { listener, signal };
        });
        let stderr = "";
        let stdout = "";
        let outputTooLarge = false;

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (outputTooLarge) {
            return;
          }
          stdout += chunk;
          if (stdout.length > 64 * 1024 * 1024) {
            outputTooLarge = true;
            child.kill("SIGTERM");
          }
        });
        child.stderr.on("data", (chunk: string) => {
          process.stderr.write(chunk);
          if (outputTooLarge) {
            return;
          }
          stderr += chunk;
          if (stderr.length > 64 * 1024 * 1024) {
            outputTooLarge = true;
            child.kill("SIGTERM");
          }
        });
        child.once("error", (error) => {
          reject(new Error(`failed to spawn database admission runner: ${error.message}`));
        });
        child.once("close", (status) => {
          input.signal?.removeEventListener("abort", abort);
          for (const { listener, signal } of listeners) {
            process.off(signal, listener);
          }
          if (outputTooLarge) {
            reject(new Error("database admission phase output exceeded 64 MiB"));
            return;
          }
          resolve({ status, stderr, stdout });
        });
      },
    );

    if (result.status === DATABASE_ADMISSION_PHASE_YIELD_EXIT) {
      lastYieldReason = parseAdmissionYieldReason(result.stderr);
      if (attempt < maximumAttempts) {
        continue;
      }
      return { attempts: attempt, kind: "yielded", yieldReason: lastYieldReason };
    }
    if (result.status !== 0) {
      throw new DatabaseAdmissionPhaseError(result.status, result.stderr ?? "");
    }
    return { attempts: attempt, kind: "completed", stdout: result.stdout };
  }

  return { attempts: maximumAttempts, kind: "yielded", yieldReason: lastYieldReason };
}

export function databaseAdmissionYieldSummary(fields: Record<string, unknown> = {}) {
  const { checked, produced, queueDepth } = fields;
  const measuredWork =
    (typeof checked === "number" && checked > 0) ||
    (typeof produced === "number" && produced > 0) ||
    typeof queueDepth === "number";

  return {
    admissionOutcome: "phase-yielded",
    ...(lastYieldReason === null ? {} : { admissionYieldReason: lastYieldReason }),
    errors: 0,
    gateState: "paused",
    ok: true,
    ...(measuredWork ? { partial: true } : {}),
    produced: 0,
    reason: "database_admission",
    throttled: true,
    ...fields,
  };
}
