import type { FactoryStatus, SourceHealth } from "./types";

const notCollected: SourceHealth = { ok: false, at: 0, errorCategory: null };

/**
 * What every panel receives while no status document has been read. Every list is empty and every
 * source is marked not collected, so a panel says "not collected" and never claims "none".
 */
export const emptyStatus: FactoryStatus = {
  schemaVersion: 1,
  mac: { label: "" },
  capturedAt: 0,
  sources: {
    agents: notCollected,
    workers: notCollected,
    runs: notCollected,
    crews: notCollected,
    pullRequests: notCollected,
  },
  omitted: { agents: 0, workers: 0, runs: 0, pullRequests: 0 },
  agents: [],
  workers: [],
  runs: [],
  crews: [],
  projects: [],
};

/** True for the stand-in above: no status document has been read, so nothing here was collected. */
export const isNotRead = (status: FactoryStatus) => status.capturedAt === 0;
