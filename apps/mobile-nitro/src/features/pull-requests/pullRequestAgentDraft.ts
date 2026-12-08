import {
  appendPullRequestAgentPrompt,
  pullRequestAgentPrompt,
  type PullRequestAgentTask,
} from "@t3tools/client-runtime/pull-request-agent-tasks";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { readComposerDraft } from "../../state/composerDrafts.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";

const helperPrompts = new Map<string, string>();

/**
 * Adds the helper's prompt after the thread's unsent draft, replacing one an earlier helper added.
 * Call once saved drafts have loaded, or the saved draft is read as empty.
 */
export function queuePullRequestAgentPrompt(
  ref: ScopedThreadRef,
  task: PullRequestAgentTask,
  terminology: ChangeRequestTerminology,
) {
  const key = `${ref.environmentId}:${ref.threadId}`;
  const draft = readComposerDraft(key).text;
  const text = appendPullRequestAgentPrompt(draft, task, terminology, helperPrompts.get(key));
  helperPrompts.set(key, pullRequestAgentPrompt(task, terminology));
  if (text !== draft) queueComposerDraft(ref, text);
}
