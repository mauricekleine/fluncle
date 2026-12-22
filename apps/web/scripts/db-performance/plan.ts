import { type Client, type InStatement, type InValue, type ResultSet } from "@libsql/client";
import {
  getRequestScopedDatabaseClient,
  runWithDatabaseRequestScope,
} from "../../src/lib/server/database-request-scope";

export type PlanAccess = {
  minimumSearches?: number;
  paths: readonly { equalityPrefix: readonly string[]; index: string }[];
  table: string;
};

export type ExplainPlanPolicy = {
  accessPaths?: readonly PlanAccess[];
  allowFullScanOf?: readonly string[];
  forbidTempSort?: boolean;
  growingTables?: readonly string[];
};

export type ExplainPlanAnalysis = {
  details: string[];
  fullScans: { detail: string; table: string }[];
  tempSorts: string[];
  violations: string[];
};

export const path = (index: string, ...equalityPrefix: string[]) => ({ equalityPrefix, index });

export const seek = (
  table: string,
  paths: PlanAccess["paths"],
  minimumSearches = 1,
): PlanAccess => ({ minimumSearches, paths, table });

function normalizeIdentifier(identifier: string): string {
  return identifier
    .replace(/^[`"[]/, "")
    .replace(/[`"\]]$/, "")
    .toLowerCase();
}

function scannedTable(detail: string): string | undefined {
  const match = /\bSCAN\s+(?:TABLE\s+)?([`"[]?[a-zA-Z_][\w.-]*[`"\]]?)/i.exec(detail);
  const candidate = match?.[1];

  if (!candidate || /^(constant|subquery)$/i.test(candidate)) {
    return undefined;
  }

  return normalizeIdentifier(candidate);
}

export function analyzeExplainPlan(
  details: readonly string[],
  policy: ExplainPlanPolicy = {},
): ExplainPlanAnalysis {
  const fullScans = details.flatMap((detail) => {
    const table = scannedTable(detail);

    return table ? [{ detail, table }] : [];
  });
  const tempSorts = details.filter((detail) => /USE TEMP B-TREE/i.test(detail));
  const allow = new Set((policy.allowFullScanOf ?? []).map(normalizeIdentifier));
  const growing = new Set((policy.growingTables ?? []).map(normalizeIdentifier));
  const violations: string[] = [];

  for (const scan of fullScans) {
    if (growing.has(scan.table) && !allow.has(scan.table)) {
      violations.push(`forbidden full scan of growing table ${scan.table}: ${scan.detail}`);
    }
  }

  if (policy.forbidTempSort && tempSorts.length > 0) {
    violations.push(...tempSorts.map((detail) => `forbidden temporary sort: ${detail}`));
  }

  for (const access of policy.accessPaths ?? []) {
    const searches = details.flatMap((detail) => {
      const table = /\bSEARCH\s+(?:TABLE\s+)?(\S+)/i.exec(detail)?.[1];
      if (!table || normalizeIdentifier(table) !== normalizeIdentifier(access.table)) {
        return [];
      }
      const match = /\bUSING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s*\(([^)]*)\)/i.exec(detail);
      return [
        {
          detail,
          index: normalizeIdentifier(match?.[1] ?? ""),
          terms: (match?.[2] ?? "").split(/\s+AND\s+/i),
        },
      ];
    });
    if (searches.length < (access.minimumSearches ?? 1)) {
      violations.push(`required indexed search of ${access.table} was absent`);
    }
    for (const search of searches) {
      const allowed = access.paths.some(
        (path) =>
          normalizeIdentifier(path.index) === search.index &&
          path.equalityPrefix.every((column, i) => {
            const term = /^\s*([^\s=]+)\s*=\s*\?\s*$/.exec(search.terms[i] ?? "");
            return (
              term !== null && normalizeIdentifier(term[1] ?? "") === normalizeIdentifier(column)
            );
          }),
      );
      if (!allowed) {
        violations.push(`forbidden access path for ${access.table}: ${search.detail}`);
      }
    }
  }

  return { details: [...details], fullScans, tempSorts, violations };
}

export type PlanRead = {
  id: string;
  policy: ExplainPlanPolicy;
  read: () => Promise<unknown>;
};

export type PlanContract = {
  id: string;
  policy: ExplainPlanPolicy;
  statement: { args: InValue[]; sql: string };
};

async function captureStatements(read: PlanRead["read"]): Promise<PlanContract["statement"][]> {
  const captured: PlanContract["statement"][] = [];
  const execute = async (statement: InStatement): Promise<ResultSet> => {
    if (typeof statement === "string" || !Array.isArray(statement.args)) {
      throw new Error("plan capture requires positional bound SQL");
    }
    captured.push({ args: statement.args, sql: statement.sql });
    return {
      columnTypes: [],
      columns: [],
      lastInsertRowid: undefined,
      rows: [],
      rowsAffected: 0,
      toJSON: () => ({}),
    };
  };
  const client = {
    batch: (statements: InStatement[]) => Promise.all(statements.map(execute)),
    execute,
  };

  await runWithDatabaseRequestScope(async () => {
    await getRequestScopedDatabaseClient("primary", async () => client as unknown as Client);
    await read();
  });

  return captured;
}

export async function capturePlanContracts(reads: readonly PlanRead[]): Promise<PlanContract[]> {
  const contracts: PlanContract[] = [];
  for (const { id, policy, read } of reads) {
    const statements = await captureStatements(read);
    if (statements.length === 0) {
      throw new Error(`plan read emitted no SQL: ${id}`);
    }
    contracts.push(
      ...statements.map((statement, index) => ({ id: `${id}.${index + 1}`, policy, statement })),
    );
  }
  return contracts;
}

export async function explainPlanContract(
  client: Pick<Client, "execute">,
  { policy, statement }: PlanContract,
): Promise<ExplainPlanAnalysis> {
  const result = await client.execute({
    args: statement.args,
    sql: `EXPLAIN QUERY PLAN ${statement.sql}`,
  });
  const details = result.rows.map((row) => {
    if (typeof row.detail !== "string") {
      throw new Error("EXPLAIN QUERY PLAN row has no string detail");
    }
    return row.detail;
  });
  return analyzeExplainPlan(details, policy);
}

export async function planViolations(
  client: Pick<Client, "execute">,
  contracts: readonly PlanContract[],
): Promise<string[]> {
  const violations: string[] = [];
  for (const contract of contracts) {
    const analysis = await explainPlanContract(client, contract);
    violations.push(...analysis.violations.map((violation) => `${contract.id}: ${violation}`));
  }
  return violations;
}
