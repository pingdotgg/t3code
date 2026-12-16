/** Fakes shared by the Jira agent tests. */
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import type { AgentAccountRow } from "./JiraAgentStore.ts";

export const memoryStore = JiraAgentStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

export const accountRow = (overrides: Partial<AgentAccountRow> = {}): AgentAccountRow => ({
  accountId: null,
  displayName: "J4 Bot",
  jiraUserId: "bot-1",
  jiraUserName: null,
  jiraUserKey: null,
  site: "acme.atlassian.net",
  siteUrl: "https://acme.atlassian.net",
  botOnly: true,
  status: "connected",
  webhookMode: "none",
  hookToken: null,
  webhookSecret: null,
  webhookId: null,
  webhookRegistered: false,
  lastPublicUrl: null,
  lastDeliveryAt: null,
  lastPolledAt: null,
  addedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});
