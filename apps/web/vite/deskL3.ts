// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { amountUsd, l3Reason, type L3Issue } from "../src/components/desk/l3.logic.ts";
import type { DeskResult } from "../src/components/desk/paint.logic.ts";
import { scheduleWake } from "../src/components/desk/schedule.logic.ts";

type Stored = {
  readonly lastCovered: string;
  readonly epoch: string;
  readonly result: DeskResult;
};

export type ColumnBody =
  | { readonly state: "night" }
  | { readonly state: "ready"; readonly result: DeskResult }
  | { readonly state: "error"; readonly message: string };

const deskHome = NodePath.join(NodeOS.homedir(), ".openclaw", "desk");
const statePath = NodePath.join(NodeOS.homedir(), ".t3", "desk-l3.json");

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

const dublinHour = (now: Date) =>
  Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );

const dublinHourStart = (now: Date, hour: number) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(value("year"), value("month") - 1, value("day"), hour, 0);
  const shown = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(wall));
  const num = (type: string) => Number(shown.find((part) => part.type === type)?.value);
  const shownUtc = Date.UTC(num("year"), num("month") - 1, num("day"), num("hour"), num("minute"));
  return new Date(wall - (shownUtc - wall));
};

const linearIssues = async (apiKey: string, projectId: string): Promise<L3Issue[]> => {
  const nodes: L3Issue[] = [];
  let after: string | null = null;
  do {
    const response = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        query: `query($id: String!, $after: String) { project(id: $id) { issues(first: 50, after: $after, filter: { state: { type: { nin: ["completed","canceled","duplicate"] } } }) {
          nodes { identifier title url createdAt }
          pageInfo { hasNextPage endCursor } } } }`,
        variables: { id: projectId, after },
      }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error("Linear is not connected on this Mac.");
    }
    if (!response.ok) throw new Error(`Linear failed (${response.status})`);
    const json = (await response.json()) as {
      errors?: { message: string }[];
      data?: {
        project: {
          issues: {
            nodes: { identifier: string; title: string; url: string; createdAt: string }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        } | null;
      };
    };
    if (json.errors?.length) throw new Error("Linear refused the L3 read.");
    const page = json.data?.project?.issues;
    if (!page) throw new Error("Linear project was not found.");
    for (const node of page.nodes) {
      nodes.push({
        id: node.identifier,
        title: node.title,
        url: node.url,
        createdAt: node.createdAt,
        amountUsd: amountUsd(node.title),
      });
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return nodes;
};

export const readL3Column = async (now = new Date()): Promise<ColumnBody> => {
  const stored = readJson<Stored>(statePath);
  const hour = dublinHour(now);
  if (hour >= 22 || hour < 6) {
    return stored ? { state: "ready", result: stored.result } : { state: "night" };
  }

  const config = readJson<{ linear?: { l3ProjectId?: string } }>(
    NodePath.join(deskHome, "config.json"),
  );
  const secrets = readJson<{ linearApiKey?: string }>(NodePath.join(deskHome, "secrets.json"));
  const projectId = config?.linear?.l3ProjectId;
  const apiKey = secrets?.linearApiKey;
  if (!apiKey || !projectId)
    return { state: "error", message: "Linear is not connected on this Mac." };

  const lastCovered = stored ? new Date(stored.lastCovered) : dublinHourStart(now, 6);
  const span = scheduleWake("l3", now, lastCovered);
  if (span === null) {
    return stored ? { state: "ready", result: stored.result } : { state: "night" };
  }

  const deskState = readJson<{ draftsFromIso?: string }>(NodePath.join(deskHome, "state.json"));
  const epoch = deskState?.draftsFromIso ?? stored?.epoch ?? now.toISOString();
  const epochMs = new Date(epoch).getTime();
  const issues = await linearIssues(apiKey, projectId);
  const items = issues.flatMap((issue) => {
    const reason = l3Reason(issue, now, epochMs);
    if (!reason) return [];
    return [{ id: issue.id, title: `${issue.title} (${issue.id})`, reason }];
  });
  const threadId = `l3-${span.to}`;
  const result: DeskResult =
    items.length === 0 ? { show: false, threadId, items: [] } : { show: true, threadId, items };
  const next: Stored = { lastCovered: now.toISOString(), epoch, result };
  NodeFS.mkdirSync(NodePath.join(NodeOS.homedir(), ".t3"), { recursive: true });
  NodeFS.writeFileSync(statePath, JSON.stringify(next), { mode: 0o600 });
  return { state: "ready", result };
};

export const bindL3Thread = (input: {
  readonly threadId: string;
  readonly environmentId: string;
  readonly suggested?: string;
}) => {
  const stored = readJson<Stored>(statePath);
  if (!stored) return;
  const items = stored.result.items.map((item, index) =>
    input.suggested !== undefined && index === 0 ? { ...item, suggested: input.suggested } : item,
  );
  NodeFS.writeFileSync(
    statePath,
    JSON.stringify({
      lastCovered: stored.lastCovered,
      epoch: stored.epoch,
      result: {
        ...stored.result,
        threadId: input.threadId,
        environmentId: input.environmentId,
        items,
      },
    }),
    { mode: 0o600 },
  );
};
