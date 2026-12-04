import {
  ARTIFACT_CHANGE_API_MAX_LIMIT,
  ARTIFACT_COMPACTION_API_MAX_LIMIT,
  ARTIFACT_SNAPSHOT_API_MAX_LIMIT,
  ARTIFACT_SUPPORTED_CONTRACTS,
  type ArtifactContract,
  type ArtifactStream,
} from "@fluncle/contracts/orpc";
import { adminContractRequest } from "../admin-contract-api";

export {
  ARTIFACT_CHANGE_API_MAX_LIMIT,
  ARTIFACT_COMPACTION_API_MAX_LIMIT,
  ARTIFACT_SNAPSHOT_API_MAX_LIMIT,
};

export function parseArtifactContracts(values: string[]): ArtifactContract[] {
  if (values.length === 0) {
    throw new Error("At least one --contract is required");
  }

  const supported = new Map(
    ARTIFACT_SUPPORTED_CONTRACTS.map((contract) => [
      `${contract.stream}@${contract.streamVersion}/${contract.formatVersion}`,
      contract,
    ]),
  );
  const contracts = values.map((value) => {
    const contract = supported.get(value);

    if (contract === undefined) {
      throw new Error(
        `Unsupported artifact contract ${JSON.stringify(value)}; expected one of: ${[...supported.keys()].join(", ")}`,
      );
    }

    return { ...contract };
  });

  if (new Set(values).size !== values.length) {
    throw new Error("Artifact contracts must be unique");
  }

  return contracts;
}

export function parseArtifactStream(value: string): ArtifactStream {
  const stream = ARTIFACT_SUPPORTED_CONTRACTS.find((contract) => contract.stream === value)?.stream;

  if (stream === undefined) {
    throw new Error(
      `Unsupported artifact stream ${JSON.stringify(value)}; expected one of: ${ARTIFACT_SUPPORTED_CONTRACTS.map((contract) => contract.stream).join(", ")}`,
    );
  }

  return stream;
}

export function parseArtifactInteger(
  value: string,
  flag: string,
  options: { maximum?: number; minimum?: number } = {},
): number {
  const parsed = Number(value);
  const minimum = options.minimum ?? 1;

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    (options.maximum !== undefined && parsed > options.maximum)
  ) {
    const range =
      options.maximum === undefined
        ? `at least ${minimum}`
        : `between ${minimum} and ${options.maximum}`;
    throw new Error(`${flag} must be a safe integer ${range}`);
  }

  return parsed;
}

export async function registerArtifactConsumerCommand(input: {
  consumerId: string;
  contracts: ArtifactContract[];
}) {
  return adminContractRequest("register_artifact_consumer", input);
}

export async function getArtifactConsumerCommand(consumerId: string) {
  return adminContractRequest("get_artifact_consumer", { consumerId });
}

export async function listArtifactSnapshotCommand(input: {
  consumerId: string;
  limit: number;
  stream: ArtifactStream;
  streamVersion: number;
}) {
  return adminContractRequest("list_artifact_snapshot", {
    consumerId: input.consumerId,
    limit: String(input.limit),
    stream: input.stream,
    streamVersion: String(input.streamVersion),
  });
}

export async function checkpointArtifactRebuildCommand(input: {
  consumerDigest: string;
  consumerId: string;
  consumerItemCount: number;
  generation: string;
  pageDigest: string;
  pageLimit: number;
  stream: ArtifactStream;
  streamVersion: number;
}) {
  return adminContractRequest("checkpoint_artifact_rebuild", input);
}

export async function activateArtifactConsumerCommand(consumerId: string) {
  return adminContractRequest("activate_artifact_consumer", { consumerId });
}

export async function listArtifactChangesCommand(input: { consumerId: string; limit: number }) {
  return adminContractRequest("list_artifact_changes", {
    consumerId: input.consumerId,
    limit: String(input.limit),
  });
}

export async function acknowledgeArtifactChangesCommand(input: {
  batchDigest: string;
  consumerId: string;
  eventCount: number;
  fromSeq: number;
  throughSeq: number;
}) {
  return adminContractRequest("acknowledge_artifact_changes", input);
}

export async function inactivateArtifactConsumerCommand(consumerId: string) {
  return adminContractRequest("inactivate_artifact_consumer", { consumerId });
}

export async function compactArtifactChangesCommand(limit: number) {
  return adminContractRequest("compact_artifact_changes", {
    limit,
  });
}
