import { useAtomValue } from "@effect/atom-react";
import { scheduledUpdateText } from "@t3tools/client-runtime/state/scheduled-update";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerScheduledUpdate } from "@t3tools/contracts/server";
import { msg, T, useMessages } from "gt-react";

import { useManagedPolicy } from "~/state/managedPolicy";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import {
  canUpdateServer,
  ServerUpdateErrorText,
  serverUpdateErrorToast,
  updateFailureMessage,
  useServerUpdate,
} from "./ServerUpdateAction";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";

interface ScheduledServerUpdateProps {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly scheduled: ServerScheduledUpdate;
}

/** What an update waits for before it restarts the server, or why the restart failed. */
export function ScheduledServerUpdateText({
  scheduled,
}: Pick<ScheduledServerUpdateProps, "scheduled">) {
  const text = scheduledUpdateText(scheduled, useMessages());
  const { failure } = scheduled;
  return (
    <span
      dir={textDirection(text)}
      className={failure === undefined ? "min-w-0" : "min-w-0 break-words text-destructive"}
      {...(failure === undefined ? {} : { role: "alert" })}
    >
      {failure === undefined ? text : <ServerUpdateErrorText message={failure} />}
    </span>
  );
}

export function ScheduledServerUpdateActions({
  environmentId,
  serverLabel,
  scheduled,
}: ScheduledServerUpdateProps) {
  const update = useServerUpdate();
  const m = useMessages();
  const cancelUpdate = useAtomCommand(serverEnvironment.cancelScheduledUpdate, {
    reportFailure: false,
  });
  const canUpdate = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  const denied = managedUpdatesDenial(useManagedPolicy(environmentId)) !== undefined;
  if (!canUpdate) return null;
  const failed = scheduled.failure !== undefined;
  const cancel = async () => {
    const result = await cancelUpdate({ environmentId, input: {} });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      serverUpdateErrorToast(
        m(msg("Could not cancel update")),
        updateFailureMessage(squashAtomCommandFailure(result), m),
      ),
    );
  };
  return (
    <span className="flex shrink-0 gap-1">
      {denied ? null : (
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void update({
              environmentId,
              serverLabel,
              selfUpdate: null,
              ...scheduled.request,
              restartNow: !failed,
            })
          }
        >
          {failed ? <T>Retry</T> : <T>Restart now</T>}
        </Button>
      )}
      <Button size="xs" variant="ghost" onClick={() => void cancel()}>
        {failed ? <T>Dismiss</T> : <T>Cancel</T>}
      </Button>
    </span>
  );
}

export function ScheduledServerUpdate(props: ScheduledServerUpdateProps) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
      <ScheduledServerUpdateText scheduled={props.scheduled} />
      <ScheduledServerUpdateActions {...props} />
    </div>
  );
}
