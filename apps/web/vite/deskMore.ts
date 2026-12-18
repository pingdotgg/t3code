// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const t3 = NodePath.join(NodeOS.homedir(), ".t3");
const deskHome = NodePath.join(NodeOS.homedir(), ".openclaw", "desk");
const watchPath = NodePath.join(t3, "desk-watches.json");
const promptPath = NodePath.join(t3, "desk-prompts.json");

export type WatchItem = { readonly id: string; readonly title: string };
export type MeetingItem = {
  readonly title: string;
  readonly when: string;
  readonly notes: string | null;
  readonly transcript: string | null;
  readonly notesMissing: string | null;
  readonly transcriptMissing: string | null;
};
export type TaskItem = { readonly id: string; readonly title: string };
export type UpdateRow = {
  readonly who: string;
  readonly issueId: string;
  readonly title: string;
  readonly change: string;
};

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

const save = (path: string, value: unknown) => {
  NodeFS.mkdirSync(t3, { recursive: true });
  NodeFS.writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
};

export const readWatches = (): WatchItem[] => readJson<WatchItem[]>(watchPath) ?? [];

export const addWatch = (title: string) => {
  const watches = readWatches();
  watches.push({ id: `watch-${Date.now()}`, title });
  save(watchPath, watches);
};

export const dropWatch = (id: string) => {
  save(
    watchPath,
    readWatches().filter((watch) => watch.id !== id),
  );
};

export const readPrompts = (): string[] => readJson<string[]>(promptPath) ?? [];

export const addPrompt = (text: string) => {
  const prompts = readPrompts();
  prompts.push(text);
  save(promptPath, prompts);
};

const linear = async (apiKey: string, query: string, variables: Record<string, unknown>) => {
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: apiKey, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`Linear failed (${response.status})`);
  const json = (await response.json()) as { data?: unknown; errors?: { message: string }[] };
  if (json.errors?.length) throw new Error("Linear refused the read.");
  return json.data;
};

export const readDailyTasks = async (): Promise<TaskItem[]> => {
  const config = readJson<{ linear?: { evanUserId?: string } }>(
    NodePath.join(deskHome, "config.json"),
  );
  const secrets = readJson<{ linearApiKey?: string }>(NodePath.join(deskHome, "secrets.json"));
  if (!secrets?.linearApiKey || !config?.linear?.evanUserId) return [];
  const data = (await linear(
    secrets.linearApiKey,
    `query($id: ID!) { issues(first: 30, filter: { assignee: { id: { eq: $id } }, state: { type: { eq: "started" } } }) {
      nodes { identifier title } } }`,
    { id: config.linear.evanUserId },
  )) as { issues: { nodes: { identifier: string; title: string }[] } };
  return data.issues.nodes.map((issue) => ({ id: issue.identifier, title: issue.title }));
};

const googleToken = async () => {
  const secrets = readJson<{
    googleClientId?: string;
    googleClientSecret?: string;
    googleRefreshToken?: string;
  }>(NodePath.join(deskHome, "secrets.json"));
  if (!secrets?.googleClientId || !secrets.googleClientSecret || !secrets.googleRefreshToken)
    return null;
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: secrets.googleClientId,
      client_secret: secrets.googleClientSecret,
      refresh_token: secrets.googleRefreshToken,
      grant_type: "refresh_token",
    }),
  });
  const tokenJson = (await tokenResponse.json()) as { access_token?: string };
  return tokenJson.access_token ?? null;
};

const readDoc = async (access: string, fileId: string) => {
  const metaResponse = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=name,mimeType&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${access}` } },
  );
  if (!metaResponse.ok) return { title: "", text: null as string | null, missing: "no access" };
  const meta = (await metaResponse.json()) as { name?: string; mimeType?: string };
  if (/recording/i.test(meta.name ?? "") || (meta.mimeType ?? "").startsWith("video/")) {
    return { title: meta.name ?? "", text: null, missing: null };
  }
  const exportable = (meta.mimeType ?? "").startsWith("application/vnd.google-apps.");
  const url = exportable
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text/plain`
    : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const body = await fetch(url, { headers: { Authorization: `Bearer ${access}` } });
  if (!body.ok) return { title: meta.name ?? "", text: null, missing: "no access" };
  return { title: meta.name ?? "", text: await body.text(), missing: null };
};

export const readMeetings = async (now = new Date()): Promise<MeetingItem[]> => {
  const access = await googleToken();
  if (!access) return [];
  const start = new Date(now.getTime() - 18 * 3_600_000).toISOString();
  const events = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(start)}&timeMax=${encodeURIComponent(now.toISOString())}&singleEvents=true&orderBy=startTime&showDeleted=false`,
    { headers: { Authorization: `Bearer ${access}` } },
  );
  if (!events.ok) return [];
  const json = (await events.json()) as {
    items?: {
      summary?: string;
      description?: string;
      start?: { dateTime?: string; date?: string };
      end?: { dateTime?: string; date?: string };
      attendees?: { self?: boolean; responseStatus?: string }[];
      attachments?: { fileId?: string; fileUrl?: string; title?: string }[];
    }[];
  };
  const meetings: MeetingItem[] = [];
  for (const event of json.items ?? []) {
    if (!event.end?.dateTime || new Date(event.end.dateTime) > now) continue;
    if (event.start?.date && !event.start.dateTime) continue;
    if (event.attendees?.find((person) => person.self)?.responseStatus === "declined") continue;
    const files = new Map<string, string>();
    for (const attachment of event.attachments ?? []) {
      const fileId =
        attachment.fileId ?? attachment.fileUrl?.match(/\/document\/d\/([a-zA-Z0-9_-]+)/)?.[1];
      if (fileId) files.set(fileId, attachment.title ?? "");
    }
    for (const match of (event.description ?? "").matchAll(
      /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/g,
    )) {
      const fileId = match[1];
      if (fileId && !files.has(fileId)) files.set(fileId, "");
    }
    let notes: string | null = null;
    let transcript: string | null = null;
    let notesMissing: string | null = files.size === 0 ? "no notes doc" : null;
    let transcriptMissing: string | null = files.size === 0 ? "no transcript doc" : null;
    for (const [fileId, title] of files) {
      if (/recording/i.test(title)) continue;
      const doc = await readDoc(access, fileId);
      const name = doc.title || title;
      if (/transcript/i.test(name)) {
        transcript = doc.text;
        transcriptMissing = doc.missing;
      } else if (/notes/i.test(name) || !transcript) {
        notes = doc.text;
        notesMissing = doc.missing;
      }
    }
    meetings.push({
      title: event.summary ?? "Untitled meeting",
      when: event.start?.dateTime ?? "",
      notes: notes?.slice(0, 1200) ?? null,
      transcript: transcript?.slice(0, 1200) ?? null,
      notesMissing,
      transcriptMissing,
    });
  }
  return meetings;
};

export const readUpdates = async (
  now = new Date(),
): Promise<{ who: string; issueId: string; title: string; change: string }[]> => {
  const secrets = readJson<{ linearApiKey?: string }>(NodePath.join(deskHome, "secrets.json"));
  if (!secrets?.linearApiKey) return [];
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const people = ["shreyas", "vlad", "evan", "iker"];
  const rows: UpdateRow[] = [];
  for (const name of people) {
    const users = (await linear(
      secrets.linearApiKey,
      `query($q: String!) { users(filter: { name: { containsIgnoreCase: $q } }) { nodes { id name } } }`,
      { q: name },
    )) as { users: { nodes: { id: string; name: string }[] } };
    const user = users.users.nodes[0];
    if (!user) continue;
    const issues = (await linear(
      secrets.linearApiKey,
      `query($id: ID!, $since: DateTimeOrDuration!) { issues(first: 20, filter: { assignee: { id: { eq: $id } }, updatedAt: { gte: $since } }) {
        nodes { identifier title } } }`,
      { id: user.id, since },
    )) as { issues: { nodes: { identifier: string; title: string }[] } };
    for (const issue of issues.issues.nodes) {
      rows.push({
        who: user.name,
        issueId: issue.identifier,
        title: issue.title,
        change: "updated",
      });
    }
  }
  return rows;
};
