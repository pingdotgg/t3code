// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { commandNotificationLabel } from "@t3tools/shared/toolActivity";
import { isSubstantiveReply, isThinReply } from "@t3tools/shared/turnFoldReplies";
import { type M, msg, part, plural } from "gt-i18n";

interface Entry {
  readonly id: string;
  readonly createdAt: string;
}

interface Message {
  readonly role: string;
  readonly runId?: RunId | null | undefined;
  readonly text: string;
  readonly streaming: boolean;
  readonly attachments?: readonly unknown[] | undefined;
}

interface Adapter<T> {
  message(entry: T): Message | undefined;
  runId(entry: T): RunId | null;
  items(entry: T): readonly OrchestrationV2TurnItem[];
}

interface Fold {
  readonly runId: RunId;
  readonly hiddenEntryIds: ReadonlySet<string>;
}

const normalizeCommand = (text: string) => text.replace(/\s+/g, " ").trim();

// A command notification names the command, but doesn't carry its launch run.
function commandWakeLaunches<T>(entries: readonly T[], adapter: Adapter<T>) {
  const commands = new Map<string, RunId>();
  const deferred = new Set<RunId>();
  const launches = new Map<RunId, Set<RunId>>();
  for (const entry of entries) {
    for (const item of adapter.items(entry)) {
      if (!item.runId) continue;
      if (item.deferredWork) deferred.add(item.runId);
      if (item.type === "command_execution") {
        for (const text of [item.input, item.description]) {
          if (text) commands.set(normalizeCommand(text), item.runId);
        }
      }
      if (item.type !== "notification" || item.source.kind !== "command") continue;
      const label = item.detail ?? commandNotificationLabel(item)?.command;
      const candidates = launches.get(item.runId) ?? new Set<RunId>();
      launches.set(item.runId, candidates);
      if (label === undefined) {
        for (const id of commands.values()) candidates.add(id);
      } else {
        const text = normalizeCommand(label.replace(/…$/, ""));
        const launch =
          commands.get(text) ??
          ((item.detailTruncated || label.endsWith("…")) && text
            ? [...commands].findLast(([command]) => command.startsWith(text))?.[1]
            : undefined);
        if (launch) {
          candidates.add(launch);
          continue;
        }
      }
      for (const id of deferred) candidates.add(id);
    }
  }
  return launches;
}

type Reply<T> = { entry: T; message: Message; runId: RunId };
type Notice<T> = { entry: T; item: Extract<OrchestrationV2TurnItem, { type: "notification" }> };

export function streamingUpdateStage(message: Pick<Message, "text">) {
  if (!message.text.trim()) return "empty";
  return isSubstantiveReply(message) ? "answer" : "progress";
}

function selectUpdates<T extends Entry>(
  section: readonly T[],
  updates: readonly Reply<T>[],
  adapter: Adapter<T>,
  commandLaunches: () => ReadonlyMap<RunId, ReadonlySet<RunId>>,
  active: (runId: RunId) => boolean,
) {
  const agents = new Set<string>();
  const notices = new Map<RunId, Notice<T>[]>();
  const runIds = new Set(updates.map((reply) => reply.runId));
  for (const row of section) {
    const runId = adapter.runId(row);
    if (runId) runIds.add(runId);
    for (const item of adapter.items(row)) {
      if (item.type === "subagent") {
        agents.add(item.subagentId);
        if (item.childThreadId) agents.add(item.childThreadId);
      }
      const owner = item.runId ?? runId;
      if (item.type === "notification" && owner) {
        const list = notices.get(owner) ?? [];
        list.push({ entry: row, item });
        notices.set(owner, list);
      }
    }
  }
  // Monitor-only runs follow the existing Labs preference for pull request updates.
  for (const reports of notices.values()) {
    if (reports.every(({ item }) => item.source.kind === "monitor")) return null;
  }
  const latest = updates.at(-1)!;
  const keep = new Set([latest.entry.id]);
  const hidden = new Set<string>();
  for (const [i, { entry, message, runId }] of updates.entries()) {
    const reports = notices.get(runId) ?? [];
    const older =
      reports.length > 0 &&
      reports.every(({ item }) => {
        const origin = item.source;
        if (origin.kind === "delegated_task")
          return !origin.taskIds.some((task) => agents.has(task));
        if (origin.kind === "subagent")
          return origin.childThreadId != null && !agents.has(origin.childThreadId);
        if (origin.kind !== "command") return false;
        const launches = commandLaunches().get(runId);
        return launches && launches.size > 0 && ![...launches].some((run) => runIds.has(run));
      });
    if (older) {
      keep.add(entry.id);
      if (i > 0) keep.add(updates[i - 1]!.entry.id);
    } else if (!message.streaming && !active(runId)) {
      for (const notice of reports) {
        if (notice.item.outcome === "completed" && notice.item.source.kind !== "monitor") {
          hidden.add(notice.entry.id);
        }
      }
    }
    if (
      message.streaming ||
      message.attachments?.length ||
      (isSubstantiveReply(message) && !isThinReply(message.text.trim()))
    ) {
      keep.add(entry.id);
    }
  }
  if (
    (latest.message.streaming || active(latest.runId)) &&
    streamingUpdateStage(latest.message) !== "answer"
  ) {
    const answer =
      updates.findLast(({ message }) => isSubstantiveReply(message)) ?? updates.at(-2)!;
    keep.add(answer.entry.id);
  }
  const earlier = updates.filter(({ entry }) => !keep.has(entry.id));
  if (!earlier.length) return null;
  for (const reply of earlier) hidden.add(reply.entry.id);
  return { earlier, hidden, keep };
}

/** Combine existing work folds and superseded replies under one disclosure per prompt. */
export function deriveUpdateSections<T extends Entry, F extends Fold>(
  entries: readonly T[],
  source: readonly T[],
  adapter: Adapter<T>,
  folds: ReadonlyMap<string, F>,
  resolve: M,
  active: (runId: RunId) => boolean,
) {
  let launches: ReturnType<typeof commandWakeLaunches<T>> | undefined;
  const commandLaunches = () => (launches ??= commandWakeLaunches(source, adapter));
  const replies = new Map<RunId, Reply<T>>();
  const sections = [];
  let start = -1;
  // Steers start new answers. Leave incomplete history before the first prompt to normal folds.
  for (let index = 0; index <= entries.length; index++) {
    const entry = entries[index];
    const message = entry && adapter.message(entry);
    if (entry && message?.role !== "user") {
      if (start >= 0 && message?.role === "assistant" && message.runId && message.text.trim()) {
        replies.set(message.runId, { entry, message, runId: message.runId });
      }
      continue;
    }
    const from = start + 1;
    start = index;
    const updates = replies.size > 1 ? [...replies.values()] : null;
    replies.clear();
    if (!updates) continue;
    const rows = entries.slice(from, index);
    const selected = selectUpdates(rows, updates, adapter, commandLaunches, active);
    if (!selected) continue;
    const { earlier, hidden, keep } = selected;
    const merged = new Map<string, F>();
    for (const row of rows) {
      const fold = folds.get(row.id);
      if (!fold) continue;
      merged.set(row.id, fold);
      for (const id of fold.hiddenEntryIds) hidden.add(id);
    }
    const members = rows.filter((row) => hidden.has(row.id) && !keep.has(row.id));
    const anchor = members[0]!;
    const count = earlier.length;
    const last = earlier.at(-1)!;
    sections.push({
      anchor,
      lastHidden: members.at(-1)!,
      merged,
      fold: {
        runId: merged.values().next().value?.runId ?? RunId.make(`updates:${anchor.id}`),
        hiddenEntryIds: new Set(members.map((row) => row.id)),
        createdAt: last.entry.createdAt,
        label: resolve(
          msg`${plural({ count }, { one: part`${{ count }} earlier update`, other: part`${{ count }} earlier updates` })}`,
        ),
        headline: updateHeadline(last.message.text),
      },
    });
  }
  return sections;
}

/** The first sentence of a reply as plain text, to name it on one line. */
export function updateHeadline(markdown: string): string {
  const line =
    markdown
      .split("\n")
      .map((text) => text.trim())
      .find((text) => /[\p{L}\p{N}]/u.test(text) && !text.startsWith("```")) ?? "";
  const plain = line
    .replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]+|~~|(?<!\w)_+|_+(?!\w)/g, "")
    .trim();
  return /^.+?[.!?](?=\s|$)/u.exec(plain)?.[0] ?? plain;
}
