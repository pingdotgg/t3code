import { useAtomValue } from "@effect/atom-react";
import {
  liveAgentPhaseLabel,
  linkedMachineStatus,
  liveAgentsPanelNote,
  liveAgentsPanelRows,
  liveAgentsScopeNote,
  settleLiveAgentsCall,
} from "@t3tools/client-runtime/live-agents";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthRelayWriteScope, resolveEnvironmentMachineKind, ThreadId } from "@t3tools/contracts";
import { reducers, tables } from "@t3tools/spacetime-relay/bindings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import type { Identity } from "spacetimedb";
import { useReducer, useSpacetimeDB, useTable } from "spacetimedb/react";

import {
  connectLiveAgents,
  createSpacetimeLinkCode,
  useLiveAgentsGiveUp,
} from "~/cloud/liveAgents";
import { LiveAgentsProvider } from "~/cloud/LiveAgentsProvider";
import { refreshCloudLinkState } from "~/cloud/cloudLinkState";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { EnvironmentRow, environmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

const NOTE_CLASSNAME = "px-3 py-2.5 text-xs text-muted-foreground sm:px-4";

/**
 * Every agent on every linked machine, pushed live from Spacetime. Rendered
 * only when T3CODE_SPACETIME_URL is configured; the connection opens while
 * the section is expanded.
 */
export function LiveAgentsSettings({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const { id, title } = useSearchableSetting()("live-agents");
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  if (!connectLiveAgents) return null;
  return (
    <FoldedSettingsSection id={id} title={title}>
      {/* An open connection keeps the identity it connected with, so an account change rebuilds it. */}
      <LiveAgentsProvider
        key={accountId ?? ""}
        fallback={
          <p className={NOTE_CLASSNAME}>
            <T>Connecting…</T>
          </p>
        }
      >
        <LiveAgentsPanel environments={environments} />
      </LiveAgentsProvider>
    </FoldedSettingsSection>
  );
}

function LiveAgentsPanel({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const { connectionError } = useSpacetimeDB();
  const gt = useGT();
  const resolve = useMessages();
  const [machines, machinesReady] = useTable(tables.myEnvironments);
  const [activityRows, activityReady] = useTable(tables.myAgentActivity);
  // Before the first rows land every machine would read as unlinked.
  const ready = machinesReady && activityReady;
  const giveUp = useLiveAgentsGiveUp(ready);
  const acceptLink = useReducer(reducers.acceptLink);
  const unlinkEnvironment = useReducer(reducers.unlinkEnvironment);
  const createLinkCode = useAtomCommand(createSpacetimeLinkCode, { reportFailure: false });
  const [pendingId, setPendingId] = useState<string | null>(null);

  const localById = new Map<string, EnvironmentPresentation>(
    environments.map((env) => [env.environmentId, env]),
  );
  const { linkedById, unreachable, activity } = liveAgentsPanelRows({
    machines,
    activity: activityRows,
    localEnvironmentIds: new Set(localById.keys()),
  });

  const run = async (key: string, failureTitle: string, action: () => Promise<void>) => {
    setPendingId(key);
    try {
      await action();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: thrownErrorMessage(error, resolve) ?? undefined,
      });
    }
    setPendingId(null);
    // Connections settings shows a local environment's link too.
    const changed = localById.get(key);
    if (changed) refreshCloudLinkState({ environmentId: changed.environmentId });
  };

  const link = (environment: EnvironmentPresentation) =>
    run(environment.environmentId, gt`Could not link ${{ label: environment.label }}`, async () => {
      const result = await createLinkCode({ environmentId: environment.environmentId });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      await settleLiveAgentsCall(acceptLink({ code: result.value }));
    });

  const unlink = (linked: { identity: Identity; environmentId: string; label: string }) =>
    run(linked.environmentId, gt`Could not unlink ${{ label: linked.label }}`, () =>
      settleLiveAgentsCall(unlinkEnvironment({ environment: linked.identity })),
    );

  const linkButton = (key: string, linked: boolean, onClick: () => Promise<void>) =>
    ready ? (
      <Button
        variant="outline"
        size="compact"
        disabled={pendingId === key}
        onClick={() => void onClick()}
      >
        {linked ? gt`Unlink` : gt`Link`}
      </Button>
    ) : null;

  const scopeNote = liveAgentsScopeNote(accountId !== null, hasCloudPublicConfig(), resolve);
  const connectionNote = liveAgentsPanelNote(
    {
      ready,
      connectionError,
      stalled: giveUp.stalled,
    },
    resolve,
  );

  return (
    <>
      {scopeNote ? <p className={NOTE_CLASSNAME}>{scopeNote}</p> : null}
      {connectionNote ? (
        <div
          className={cn(NOTE_CLASSNAME, "flex items-center gap-3")}
          role={connectionNote.retry ? "alert" : "status"}
        >
          <span className="min-w-0 flex-1">{connectionNote.text}</span>
          {connectionNote.retry ? (
            <Button variant="outline" size="compact" onClick={giveUp.retry}>
              <T>Try again</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {environments.map((environment) => {
        const linked = linkedById.get(environment.environmentId);
        return (
          <LinkableMachineRow
            key={environment.environmentId}
            environment={environment}
            subtitle={
              linked
                ? `${linkedMachineStatus(linked, resolve)} · ${environmentTransportLabel(environment)}`
                : environmentTransportLabel(environment)
            }
            linked={linked !== undefined}
            button={linkButton(environment.environmentId, linked !== undefined, () =>
              linked ? unlink(linked) : link(environment),
            )}
          />
        );
      })}
      {unreachable.map((linked) => (
        <EnvironmentRow
          key={linked.identity.toHexString()}
          kind="server"
          label={linked.label}
          subtitle={linkedMachineStatus(linked, resolve)}
        >
          {linkButton(linked.environmentId, true, () => unlink(linked))}
        </EnvironmentRow>
      ))}
      {!ready ? null : activity.length === 0 ? (
        <p className={NOTE_CLASSNAME}>
          {machines.length === 0 ? (
            <T>Link a machine to see its agents here.</T>
          ) : (
            <T>No active agents.</T>
          )}
        </p>
      ) : (
        activity.map(({ item, machine }) => {
          const local = machine ? localById.get(machine.environmentId) : undefined;
          const body = (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{item.threadTitle}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {[machine?.label, item.projectTitle, item.headline].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {liveAgentPhaseLabel(item.phase, resolve)}
              </span>
            </>
          );
          const className = cn(
            "flex items-center gap-3 px-3 py-2.5 sm:px-4",
            machine?.online === false && "opacity-60",
          );
          return local ? (
            <Link
              key={item.key}
              to="/$environmentId/$threadId"
              params={{
                environmentId: local.environmentId,
                threadId: ThreadId.make(item.threadId),
              }}
              className={cn(className, "hover:bg-accent")}
            >
              {body}
            </Link>
          ) : (
            <div key={item.key} className={className}>
              {body}
            </div>
          );
        })
      )}
    </>
  );
}

/** A local machine's row; linking it needs relay:write, and T3 Connect allowed by its policy. */
function LinkableMachineRow(props: {
  readonly environment: EnvironmentPresentation;
  readonly subtitle: string;
  readonly linked: boolean;
  readonly button: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = props.environment;
  const canWriteRelay = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const policyDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "connect",
    messages,
  );
  // Unlinking stays possible either way.
  const linkDenial = props.linked
    ? undefined
    : (policyDenial ??
      (canWriteRelay
        ? undefined
        : gt`This connection needs permission to view and manage T3 Connect settings.`));
  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(props.environment.serverConfig)}
      label={props.environment.label}
      subtitle={linkDenial ?? props.subtitle}
    >
      {linkDenial ? null : props.button}
    </EnvironmentRow>
  );
}
