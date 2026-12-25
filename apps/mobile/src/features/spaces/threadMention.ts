import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceKnownMark } from "@t2code/contracts/spaces";

type ThreadMentionMark = Extract<SpaceKnownMark, { type: "thread_mention" }>;

/** The session a run mentions, only when that session's environment is connected here; otherwise the run stays plain text. */
export function openableThreadMention(
  marks: readonly SpaceKnownMark[],
  connected: ReadonlySet<EnvironmentId>,
): ThreadMentionMark["target"] | null {
  const mark = marks.find((candidate): candidate is ThreadMentionMark => {
    return candidate.type === "thread_mention";
  });
  return mark && connected.has(mark.target.environmentId) ? mark.target : null;
}
