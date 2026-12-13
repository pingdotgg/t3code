// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import * as NodeCrypto from "node:crypto";

import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@t3tools/contracts";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";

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

/** Whether thread lists show the thread as its own row, not under another thread or run. */
export const listedOnItsOwn = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * The pin key for a thread joining a group, or undefined when the group is not pinned: no member
 * is, and not every member settled remembering its key. Null when no key fits before the next of
 * `pinnedKeys` or a listed member has none; the thread then lists below the group's others.
 */
export function joinedGroupPinKey(
  members: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      | "lineage"
      | "delegatedFrom"
      | "workflowRun"
      | "archivedAt"
      | "pinnedAt"
      | "pinOrderKey"
      | "settledOverride"
    >
  >,
  pinnedKeys: ReadonlyArray<string | null | undefined>,
): string | null | undefined {
  const listed = members.filter((member) => member.archivedAt === null && listedOnItsOwn(member));
  const pinned = listed.filter((member) => member.pinnedAt != null);
  const keyed =
    pinned.length > 0
      ? pinned
      : listed.length > 0 &&
          listed.every(
            (member) => member.settledOverride === "settled" && member.pinOrderKey != null,
          )
        ? listed
        : undefined;
  if (keyed === undefined) return undefined;
  // Clients list a keyless member after the keys of members older than it, and a keyless
  // newcomer after it. Any key here could sort the newcomer above it.
  if (
    pinned.length > 0 &&
    listed.some((member) => member.settledOverride !== "settled" && member.pinOrderKey == null)
  )
    return null;
  // Clients list a group at its first key. A pinned group already holds it, so the thread joins
  // after its last; a settled one is listed by the joining thread alone, so it takes the first.
  let base: string | null = null;
  for (const { pinOrderKey } of keyed) {
    if (
      pinOrderKey != null &&
      (base === null || (pinned.length > 0 ? pinOrderKey > base : pinOrderKey < base))
    )
      base = pinOrderKey;
  }
  if (base === null) return null;
  let next: string | null = null;
  for (const key of [...pinnedKeys, ...keyed.map((member) => member.pinOrderKey)]) {
    if (key != null && key > base && (next === null || key < next)) next = key;
  }
  return pinOrderKeyBetween(base, next);
}
