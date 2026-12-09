import { type DataCollection } from "@sentry/core";

const V10_PII_KEY_SNIPPETS = ["forwarded", "-ip", "remote-", "via", "-user"];

export const SENTRY_V10_DATA_COLLECTION = {
  cookies: false,
  databaseQueryData: false,
  frameContextLines: 7,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: true, variables: true },
  httpBodies: [],
  httpHeaders: {
    request: { deny: V10_PII_KEY_SNIPPETS },
    response: { deny: V10_PII_KEY_SNIPPETS },
  },
  mcp: { inputs: false, outputs: false },
  queues: false,
  stackFrameVariables: true,
  urlQueryParams: { deny: V10_PII_KEY_SNIPPETS },
  userInfo: false,
} satisfies DataCollection;

export const SENTRY_V10_COLLECTION_OPTIONS = {
  attachStacktrace: false,
  dataCollection: SENTRY_V10_DATA_COLLECTION,
};
