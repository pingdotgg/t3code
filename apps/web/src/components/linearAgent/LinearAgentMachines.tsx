import { useAtomValue } from "@effect/atom-react";
import {
  linearAgentMachineBlockedText,
  linearAgentMachineOptions,
  linearAgentMachinesOffered,
  linearAgentMachineStatusText,
  linearAgentRemoteSessions,
  linearAgentToggleMachine,
} from "@t3tools/client-runtime/linear-agent/machines";
import { linearAgentIndicatorShortLabel } from "@t3tools/client-runtime/linear-agent/presentation";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { linearAgentEnvironment, useLinearAgentRemoteSessions } from "../../state/linearAgent";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { linearAgentFailureText } from "./linearAgentShared";

/**
 * "Machines that take Linear work": which linked environments may run new Linear chats besides
 * this one, and where the chats that already run elsewhere are. Hidden without links.
 */
export function LinearAgentMachines({
  environmentId,
  status,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const offered = useAtomValue(offersLinkedEnvironmentsAtom(environmentId));
  const links = useEnvironmentQuery(
    offered ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const remoteSessions = linearAgentRemoteSessions(useLinearAgentRemoteSessions(environmentId));
  const saveWorkers = useAtomCommand(linearAgentEnvironment.saveWorkers, { reportFailure: false });
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const linkList = links.data?.links ?? [];
  if (!linearAgentMachinesOffered({ offered, links: linkList })) return null;

  const options = linearAgentMachineOptions(linkList, status.workerEnvironmentIds);
  const labelOf = (id: EnvironmentId) =>
    linkList.find((link) => link.environmentId === id)?.label ?? id;

  const toggle = async (id: EnvironmentId, on: boolean) => {
    setFailure(null);
    setSaving(true);
    const result = await saveWorkers({
      environmentId,
      input: {
        environmentIds: linearAgentToggleMachine(status.workerEnvironmentIds, id, on),
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(linearAgentFailureText(result, gt`Could not save the machines.`));
    }
  };

  return (
    <div className="space-y-1.5 text-xs" data-testid="linear-agent-machines">
      <div className="font-medium">
        <T>Machines that take Linear work</T>
      </div>
      <p className="text-muted-foreground">
        <T>
          New chats go to the machine with the fewest active Linear sessions. Pipelines and chats
          already running stay where they are.
        </T>
      </p>
      <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
        <li className="flex items-center gap-2 px-3 py-1.5">
          <Checkbox checked disabled aria-label={gt`This machine`} />
          <span className="font-medium">
            <T>This machine</T>
          </span>
        </li>
        {options.map((option) => {
          const note =
            option.blocked === null
              ? linearAgentMachineStatusText(option.status, m)
              : linearAgentMachineBlockedText(option.blocked, m);
          return (
            <li
              key={option.environmentId}
              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1.5"
            >
              <label className="flex min-w-0 flex-auto cursor-pointer items-center gap-2 has-data-disabled:cursor-default">
                <Checkbox
                  checked={option.selected && option.blocked === null}
                  disabled={disabled || saving || option.blocked !== null}
                  onCheckedChange={(checked) => void toggle(option.environmentId, checked === true)}
                />
                <span className="min-w-0 truncate font-medium">{option.label}</span>
              </label>
              {note === null ? null : <span className="ml-auto text-muted-foreground">{note}</span>}
            </li>
          );
        })}
      </ul>
      {remoteSessions.length > 0 ? (
        <ul className="space-y-1">
          {remoteSessions.slice(0, 5).map((session) => (
            <li key={session.sessionId} className="flex items-center justify-between gap-2">
              <span className="min-w-0 break-words">
                <span className="font-medium">{session.issueIdentifier}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {labelOf(session.environmentId)}
                  {" · "}
                  {linearAgentIndicatorShortLabel(session.state, m)}
                </span>
              </span>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  void navigate({
                    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                    params: linkedThreadRouteParams({
                      viaEnvironmentId: environmentId,
                      environmentId: session.environmentId,
                      threadId: session.threadId,
                    }),
                  })
                }
              >
                <T>Open</T>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {failure ? <p className="text-destructive">{failure}</p> : null}
    </div>
  );
}
