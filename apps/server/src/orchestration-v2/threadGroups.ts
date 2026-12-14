// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import * as NodeCrypto from "node:crypto";

import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
  type ThreadGroupRule,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

const NAME_MAX_LENGTH = 80;

const nameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) => {
  const kept: string[] = [];
  let length = 0;
  let next = "";
  // Cut between grapheme clusters so a flag, joined emoji, or accented letter stays whole.
  for (const { segment } of nameGraphemes.segment(title.replace(/[\p{Cc}\s]+/gu, " ").trim())) {
    if (length + segment.length > NAME_MAX_LENGTH) {
      next = segment;
      break;
    }
    kept.push(segment);
    length += segment.length;
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  while (kept.length > 0 && /^\p{M}/u.test(next)) next = kept.pop() ?? "";
  return kept.join("").trim() || "Thread group";
};

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined for a thread that thread lists show under another thread or run. The id is new each
 * time, so a thread the user took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<OrchestrationV2ThreadShell, "title" | "lineage" | "delegatedFrom" | "workflowRun">,
): ThreadGroup | undefined =>
  listedOnItsOwn(thread)
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;

/** A thread that thread lists show as its own row, not under another thread or run. */
export const listedOnItsOwn = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A group copy as placed by hand. Only the rule filer marks a thread as filed by a rule, and only
 * an explicit rule sets one, so a copy from another machine never brings its rule here.
 */
export const handPlaced = ({
  filedBy: _,
  filedByTopic: __,
  rule: ___,
  ...group
}: ThreadGroup): ThreadGroup => group;

/**
 * The group a `thread.group.set` stores. The thread's own group keeps its rule unless the command
 * sets one, so a client that only renames cannot drop it, and keeps its rule-filed mark. Another
 * group stores a rule only when the command sets one.
 */
export const groupToStore = (
  current: ThreadGroup | null | undefined,
  command: {
    readonly group: ThreadGroup | null;
    readonly byRule?: true | undefined;
    readonly byTopic?: true | undefined;
    readonly rule?: ThreadGroupRule | null | undefined;
  },
): ThreadGroup | null => {
  if (command.group === null) return null;
  const same = current?.id === command.group.id;
  const rule = command.rule !== undefined ? command.rule : same ? current?.rule : undefined;
  const kept = same && command.byRule !== true;
  return {
    ...handPlaced(command.group),
    ...(rule ? { rule } : {}),
    ...(command.byRule === true || (kept && current?.filedBy === "rule")
      ? { filedBy: "rule" as const }
      : {}),
    ...(command.byTopic === true || (kept && current?.filedByTopic === true)
      ? { filedByTopic: true as const }
      : {}),
  };
};

/**
 * Held by group id while a group's rule is set or a thread is filed by it, so a filer never writes
 * a rule that an edit just changed. Take a thread's lock before a group's, never after.
 */
export class ThreadGroupLocks extends Context.Service<
  ThreadGroupLocks,
  KeyedLock.KeyedLock<string>
>()("t3/orchestration-v2/threadGroups/ThreadGroupLocks") {
  // Every layer that provides this constant shares one instance per build.
  static readonly layer = Layer.effect(this, KeyedLock.make<string>());
}
