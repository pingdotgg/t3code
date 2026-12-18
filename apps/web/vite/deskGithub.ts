// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DeskResult } from "../src/components/desk/paint.logic.ts";
import { scheduleWake } from "../src/components/desk/schedule.logic.ts";

type Stored = { readonly lastCovered: string; readonly result: DeskResult };
export type ColumnBody =
  | { readonly state: "night" }
  | { readonly state: "ready"; readonly result: DeskResult }
  | { readonly state: "error"; readonly message: string };

const deskHome = NodePath.join(NodeOS.homedir(), ".openclaw", "desk");
const statePath = NodePath.join(NodeOS.homedir(), ".t3", "desk-github.json");
const AUTHORS = ["IkerAlus", "shreyaspadmakiran-defuse", "vladwulf"];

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
  return new Date(wall);
};

const search = async (token: string, author: string) => {
  const q = encodeURIComponent(
    `is:pr is:open archived:false review-requested:@me author:${author}`,
  );
  const response = await fetch(`https://api.github.com/search/issues?q=${q}&per_page=50`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "attention-desk",
    },
  });
  if (!response.ok) throw new Error(`GitHub failed (${response.status})`);
  const json = (await response.json()) as {
    items: { html_url: string; title: string; repository_url: string; number: number }[];
  };
  return json.items.map((item) => ({
    id: item.html_url,
    title: `${item.repository_url.replace("https://api.github.com/repos/", "")}#${item.number} ${item.title}`,
    reason: "Review requested",
  }));
};

export const readGithubColumn = async (now = new Date()): Promise<ColumnBody> => {
  const stored = readJson<Stored>(statePath);
  if (dublinHour(now) >= 22 || dublinHour(now) < 6) {
    return stored ? { state: "ready", result: stored.result } : { state: "night" };
  }
  const secrets = readJson<{ githubToken?: string; githubTokenDefuseprotocol?: string }>(
    NodePath.join(deskHome, "secrets.json"),
  );
  const tokens = [secrets?.githubToken, secrets?.githubTokenDefuseprotocol].filter(
    (token): token is string => Boolean(token),
  );
  if (tokens.length === 0)
    return { state: "error", message: "GitHub is not connected on this Mac." };
  const lastCovered = stored ? new Date(stored.lastCovered) : dublinHourStart(now, 6);
  const span = scheduleWake("github", now, lastCovered);
  if (span === null) return stored ? { state: "ready", result: stored.result } : { state: "night" };
  const seen = new Set<string>();
  const items: DeskResult["items"][number][] = [];
  for (const token of tokens) {
    for (const author of AUTHORS) {
      for (const item of await search(token, author)) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
  }
  const result: DeskResult =
    items.length === 0
      ? { show: false, threadId: `github-${span.to}`, items: [] }
      : { show: true, threadId: `github-${span.to}`, items };
  NodeFS.mkdirSync(NodePath.join(NodeOS.homedir(), ".t3"), { recursive: true });
  NodeFS.writeFileSync(statePath, JSON.stringify({ lastCovered: now.toISOString(), result }), {
    mode: 0o600,
  });
  return { state: "ready", result };
};

export const bindGithubThread = (input: {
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
