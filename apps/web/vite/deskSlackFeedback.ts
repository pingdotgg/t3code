// oxlint-disable effecttsgo/node-builtin-import -- Desk runs in Vite middleware outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { DeskItem } from "../src/components/desk/paint.logic";
import type {
  SlackFeedback,
  SlackFeedbackCommand,
  SlackReviewExample,
} from "../src/components/desk/slackFeedback";

type Decision = Omit<SlackFeedback, "version">;
type RecordEntry = {
  channel: string;
  threadTs: string;
  messageTs: string;
  reason: string;
  policyVersion: number;
  updatedAt: string;
  current: SlackFeedback;
  previous?: Decision;
};
const empty: Decision = { status: "active", rating: null, note: "" };

function change(before: Decision, command: SlackFeedbackCommand, previous?: Decision): Decision {
  switch (command.action) {
    case "valuable":
      return {
        ...before,
        rating: "valuable",
        note: before.rating === "valuable" ? before.note : "",
      };
    case "reject":
      return {
        status: "rejected",
        rating: "irrelevant",
        note: before.rating === "irrelevant" ? before.note : "",
      };
    case "done":
      return { ...before, status: "done" };
    case "restore":
      return { ...before, status: "active" };
    case "clear":
      return { ...before, rating: null, note: "" };
    case "note":
      if (before.rating && typeof command.note === "string" && command.note.length <= 240)
        return { ...before, note: command.note.trim() };
      break;
    case "undo":
      if (previous) return previous;
  }
  throw new Error("Invalid feedback action");
}

export function createSlackFeedback(directory: string, workspace: string) {
  if (!/^[A-Z0-9]+$/.test(workspace)) throw new Error("Invalid Slack workspace");
  const path = NodePath.join(directory, "desk-slack-feedback-" + workspace + ".json");
  const read = (): Record<string, RecordEntry> =>
    NodeFS.existsSync(path) ? JSON.parse(NodeFS.readFileSync(path, "utf8")) : {};
  let entries = read();
  const key = (item: DeskItem) => [item.channel, item.threadTs, item.messageTs].join("/");
  function get(item: DeskItem) {
    return entries[key(item)]?.current;
  }
  function update(item: DeskItem, command: SlackFeedbackCommand) {
    const { channel, threadTs, messageTs, reason } = item;
    if (!channel || !threadTs || !messageTs) throw new Error("Missing Slack ask");
    entries = read();
    const id = key(item);
    const record = entries[id];
    const { version, ...before } = record?.current ?? { ...empty, version: 0 };
    if (command.version !== version) throw new Error("Suggestion has changed");
    const current = { ...change(before, command, record?.previous), version: version + 1 };
    const next = {
      ...entries,
      [id]: {
        channel,
        threadTs,
        messageTs,
        reason,
        policyVersion: 1,
        updatedAt: new Date().toISOString(),
        current,
        ...(command.action === "undo" ? {} : { previous: before }),
      },
    };
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = path + "." + process.pid + ".tmp";
    NodeFS.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    NodeFS.renameSync(temp, path);
    entries = next;
    return current;
  }
  function recent(): SlackReviewExample[] {
    return Object.values(entries)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .flatMap(({ channel, threadTs, reason, current: { rating, note } }) =>
        rating ? [{ channel, threadTs, reason, rating, note }] : [],
      )
      .slice(0, 8);
  }
  return { get, update, recent };
}
