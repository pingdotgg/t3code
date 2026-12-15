import { issueLinkInput, type IssueLaunchDraft } from "@t3tools/client-runtime/issue-launch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";

/** The thread started from an issue now exists, so it links to it. Never holds up delivery. */
export function linkLaunchedIssue(chat: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly issue: IssueLaunchDraft;
}): void {
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.linkIssue,
    {
      environmentId: chat.environmentId,
      input: issueLinkInput({
        issue: chat.issue,
        threadId: chat.threadId,
        projectId: chat.projectId,
      }),
    },
    { reportFailure: false },
  ).then((result) => {
    const failure = commandError(result);
    if (failure === null) return;
    alert(
      mNow(msg`Could not link ${{ issue: chat.issue.identifier }}`),
      `${failure}\n\n${mNow(msg("The thread was created without the issue link."))}`,
    );
  });
}
