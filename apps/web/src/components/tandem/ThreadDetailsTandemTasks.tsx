import { useAtomValue } from "@effect/atom-react";
import { hasTandemTasks, tandemTasksForThread } from "@t3tools/client-runtime/tandem-tasks";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TandemTask } from "@t3tools/contracts/desktopControl";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { desktopTandemTasksList } from "../../state/desktopControl";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { TandemTaskSummary } from "./TandemTaskSummary";

/** Tandem's open tasks, beside the thread its pill talks to; nothing on any other thread. */
export function ThreadDetailsTandemTasks({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const offered = useAtomValue(serverEnvironment.configValueAtom(environmentId), hasTandemTasks);
  const connected = useEnvironmentConnected(environmentId);
  const canRead = useAtomValue(desktopTandemTasksList.permissionAtom(environmentId));
  if (!offered || !connected || !canRead) return null;
  return <OpenTasks key={`${environmentId}:${threadId}`} threadRef={threadRef} />;
}

function OpenTasks({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const list = useAtomCommand(desktopTandemTasksList, { reportFailure: false });
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask>>([]);
  const run = useQuietThreadShellSelector(threadRef, (shell) =>
    shell?.latestRun ? `${shell.latestRun.runId}:${shell.latestRun.status}` : null,
  );
  const load = useEffectEvent(() => list({ environmentId, input: {} }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches from the server: the pill's agent changes its tasks during its turns, so each run's start and end reloads them
  useEffect(() => {
    if (run === null) return;
    let current = true;
    void load().then((result) => {
      if (current && result._tag === "Success") {
        setTasks(tandemTasksForThread(result.value, threadId));
      }
    });
    return () => {
      current = false;
    };
  }, [run, threadId]);

  if (tasks.length === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-tandem-tasks-heading"
      title={gt`Tandem tasks`}
      separated={false}
    >
      <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto px-2.5">
        {tasks.map((task) => (
          <li key={task.id} className="flex min-w-0 flex-col gap-0.5">
            <TandemTaskSummary task={task} environmentId={environmentId} />
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
