import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type IssueTrackerKind,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { commandError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { EllipsisMenu } from "../settings/EllipsisMenu.tsx";

/** The linked-threads query's input; key order is part of the query's cache key. */
export interface LinkedIssueKey {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}

/** A linked thread's menu on the issue screen: unlinks the issue from that thread. */
export function IssueThreadUnlinkMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly issue: LinkedIssueKey;
  readonly displayKey: string;
}) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [pending, setPending] = useState(false);
  if (!canOperate) return null;

  const unlink = async () => {
    if (pending) return;
    const confirmed = await confirmAlert({
      title: mNow(msg`Unlink ${{ issue: props.displayKey }}?`),
      message: mNow(
        msg`${{ thread: props.threadTitle }} stays as it is; it is no longer linked to this issue.`,
      ),
      confirmTitle: mNow(msg({ context: "verb, removes an issue link" })`Unlink`),
      destructive: true,
    });
    if (!confirmed) return;
    setPending(true);
    const { environmentId, issue } = props;
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.unlinkIssue,
      { environmentId, input: { threadId: props.threadId, ...issue } },
      { reportFailure: false },
    );
    setPending(false);
    const failure = commandError(result);
    if (failure !== null) {
      alert(mNow(msg("Could not unlink the issue")), failure);
      return;
    }
    appAtomRegistry.refresh(
      issues.linkedThreads({
        environmentId,
        input: { tracker: issue.tracker, host: issue.host, scope: issue.scope, key: issue.key },
      }),
    );
  };

  return (
    <EllipsisMenu
      accessibilityTitle={m(msg`Actions for ${{ thread: props.threadTitle }}`)}
      disabled={pending}
      items={[
        {
          id: "unlink",
          title: m(msg("Unlink from thread")),
          systemImage: "link",
          destructive: true,
        },
      ]}
      onSelect={(id) => {
        if (id === "unlink") void unlink();
      }}
    />
  );
}
