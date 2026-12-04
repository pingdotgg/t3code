import { useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import {
  liveAgentPhaseLabel,
  linkedMachineRemoteAccessNote,
  linkedMachineStatus,
  liveAgentsPanelNote,
  liveAgentsPanelRows,
  liveAgentsScopeNote,
  settleLiveAgentsCall,
} from "@t3tools/client-runtime/live-agents";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthRelayWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { reducers, tables } from "@t3tools/spacetime-relay/bindings";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createSpacetimeLinkCode,
  liveAgentsConfigured,
  LiveAgentsReconnectContext,
  SpacetimeDBProvider,
  useLiveAgentsConnection,
  useLiveAgentsGiveUp,
  useReducer,
  useSpacetimeDB,
  useTable,
} from "../cloud/liveAgents";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { SettingsSection } from "../settings/components/SettingsSection";

/**
 * Every agent on every linked machine, pushed live from Spacetime. Rendered
 * only when T3CODE_SPACETIME_URL is configured; the connection opens while
 * the section is expanded.
 */
export function LiveAgentsSettings() {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  if (!liveAgentsConfigured) return null;
  return (
    <View className="mt-5">
      <SettingsSection title={gt`Live agents`}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="flex-row items-center gap-3 p-4"
          onPress={() => setExpanded(!expanded)}
        >
          <Text className="min-w-0 flex-1 text-base text-foreground">
            <T>Linked machines and their agents</T>
          </Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
        {/* An open connection keeps the identity it connected with, so an account change rebuilds it. */}
        {expanded ? <LiveAgentsConnection key={accountId ?? ""} /> : null}
      </SettingsSection>
    </View>
  );
}

/** Opens the connection; a reconnect remounts it, which rebuilds it as the current identity. */
function LiveAgentsConnection() {
  const [generation, setGeneration] = useState(0);
  const reconnect = () => setGeneration((current) => current + 1);
  return (
    <LiveAgentsReconnectContext value={reconnect}>
      <LiveAgentsSession key={generation} />
    </LiveAgentsReconnectContext>
  );
}

/** Opens the connection once its first token is read. */
function LiveAgentsSession() {
  const connection = useLiveAgentsConnection();
  return connection ? (
    <SpacetimeDBProvider connectionBuilder={connection}>
      <LiveAgentsPanel />
    </SpacetimeDBProvider>
  ) : (
    <Text className="px-4 pb-4 text-sm text-foreground-muted">
      <T>Connecting…</T>
    </Text>
  );
}

function LiveAgentsPanel() {
  const gt = useGT();
  const resolve = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const { connectionError } = useSpacetimeDB();
  const [machines, machinesReady] = useTable(tables.myEnvironments);
  const [activityRows, activityReady] = useTable(tables.myAgentActivity);
  // Listed while this account can reach the machine through T3 Connect.
  const [endpoints] = useTable(tables.myEnvironmentEndpoints);
  // Before the first rows land every machine would read as unlinked.
  const ready = machinesReady && activityReady;
  const giveUp = useLiveAgentsGiveUp(ready);
  const acceptLink = useReducer(reducers.acceptLink);
  const unlinkEnvironment = useReducer(reducers.unlinkEnvironment);
  const createLinkCode = useAtomCommand(createSpacetimeLinkCode, { reportFailure: false });
  const [pendingId, setPendingId] = useState<string | null>(null);

  const environments = [...catalog.entries.values()].filter((entry) => entry.enabled);
  const localIds = new Set<string>(environments.map((entry) => entry.target.environmentId));
  const { linkedById, unreachable, activity } = liveAgentsPanelRows({
    machines,
    activity: activityRows,
    localEnvironmentIds: localIds,
  });

  const run = async (key: string, failureTitle: string, action: () => Promise<void>) => {
    setPendingId(key);
    try {
      await action();
    } catch (error) {
      Dialog.alert(failureTitle, thrownErrorMessage(error, resolve) ?? undefined);
    }
    setPendingId(null);
  };

  const linkMachine = async (environmentId: EnvironmentId) => {
    const result = await createLinkCode({ environmentId });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    await settleLiveAgentsCall(acceptLink({ code: result.value }));
  };

  const unlink = (linked: (typeof machines)[number]) =>
    run(linked.environmentId, gt`Could not unlink ${{ label: linked.label }}`, () =>
      settleLiveAgentsCall(unlinkEnvironment({ environment: linked.identity })),
    );

  const row = (
    key: string,
    label: string,
    subtitle: string,
    linked: boolean,
    onPress: () => Promise<void>,
    canPress = true,
  ) => (
    <View key={key} className="flex-row items-center gap-3 p-4">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
          {label}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      {ready && canPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={linked ? gt`Unlink ${{ label }}` : gt`Link ${{ label }}`}
          disabled={pendingId === key}
          className="rounded-full bg-subtle px-3.5 py-2 active:opacity-70 disabled:opacity-50"
          onPress={() => void onPress()}
        >
          <Text className="text-xs font-t3-bold text-foreground">
            {linked ? gt`Unlink` : gt`Link`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  const note = (text: string) => (
    <Text className="px-4 pb-4 text-sm text-foreground-muted">{text}</Text>
  );

  const scopeNote = liveAgentsScopeNote(accountId !== null, hasCloudPublicConfig(), resolve);
  const connectionNote = liveAgentsPanelNote(
    { ready, connectionError, stalled: giveUp.stalled },
    resolve,
  );

  return (
    <>
      {scopeNote ? note(scopeNote) : null}
      {connectionNote ? note(connectionNote.text) : null}
      {connectionNote?.retry ? (
        <Pressable
          accessibilityRole="button"
          className="mx-4 mb-4 self-start rounded-full bg-subtle px-3.5 py-2 active:opacity-70"
          onPress={giveUp.retry}
        >
          <Text className="text-xs font-t3-bold text-foreground">
            <T>Try again</T>
          </Text>
        </Pressable>
      ) : null}
      {environments.map((entry) => {
        const { environmentId, label } = entry.target;
        const linked = linkedById.get(environmentId);
        const transport = connectionCatalogDisplayUrl(entry) ?? "T3 Connect";
        const remote = linked
          ? endpoints.some((endpoint) => endpoint.environment.isEqual(linked.identity))
          : false;
        return (
          <LinkDenial key={environmentId} environmentId={environmentId} linked={!!linked}>
            {(denial) => (
              <View>
                {row(
                  environmentId,
                  label,
                  denial ??
                    (linked ? `${linkedMachineStatus(linked, resolve)} · ${transport}` : transport),
                  linked !== undefined,
                  () =>
                    linked
                      ? unlink(linked)
                      : run(environmentId, gt`Could not link ${{ label }}`, () =>
                          linkMachine(environmentId),
                        ),
                  denial === undefined,
                )}
                {linked && accountId !== null && hasCloudPublicConfig()
                  ? // Phones pair with standard scopes, which can't change it.
                    note(linkedMachineRemoteAccessNote(linked, remote, label, resolve))
                  : null}
              </View>
            )}
          </LinkDenial>
        );
      })}
      {unreachable.map((linked) =>
        row(linked.environmentId, linked.label, linkedMachineStatus(linked, resolve), true, () =>
          unlink(linked),
        ),
      )}
      {!ready
        ? null
        : activity.length === 0
          ? note(
              machines.length === 0
                ? gt`Link a machine to see its agents here.`
                : gt`No active agents.`,
            )
          : activity.map(({ item, machine }) => {
              const environmentId =
                machine && localIds.has(machine.environmentId) ? machine.environmentId : null;
              return (
                <Pressable
                  key={item.key}
                  accessibilityRole={environmentId ? "button" : undefined}
                  disabled={environmentId === null}
                  className={cn(
                    "flex-row items-center gap-3 p-4 active:opacity-70",
                    machine?.online === false && "opacity-60",
                  )}
                  onPress={() => {
                    if (environmentId) {
                      selectDetail({
                        name: "Thread",
                        params: { environmentId, threadId: item.threadId },
                      });
                    }
                  }}
                >
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text className="text-base text-foreground" numberOfLines={1}>
                      {item.threadTitle}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {[machine?.label, item.projectTitle, item.headline]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </View>
                  <Text className="text-xs text-foreground-muted">
                    {liveAgentPhaseLabel(item.phase, resolve)}
                  </Text>
                </Pressable>
              );
            })}
    </>
  );
}

/** Why this phone can't link the machine: it needs relay:write, and T3 Connect allowed by its policy. */
function LinkDenial(props: {
  readonly environmentId: EnvironmentId;
  readonly linked: boolean;
  readonly children: (denial: string | undefined) => ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canWriteRelay = useEnvironmentScope(props.environmentId, AuthRelayWriteScope);
  const policyDenial = managedCapabilityDenial(
    useEnvironmentServerConfig(props.environmentId)?.managedPolicy,
    "connect",
    resolve,
  );
  // Unlinking stays possible either way.
  const denial = props.linked
    ? undefined
    : (policyDenial ??
      (canWriteRelay
        ? undefined
        : gt`This connection needs permission to view and manage T3 Connect settings.`));
  return props.children(denial);
}
