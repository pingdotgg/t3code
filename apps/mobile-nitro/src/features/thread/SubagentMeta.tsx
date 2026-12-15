import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useElapsedClock } from "../../lib/useSecondClock.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import type { SubagentRowTone } from "./threadAgentsPresentation.ts";

type MetaSubagent = Pick<
  OrchestrationV2Subagent,
  "threadId" | "childThreadId" | "model" | "modelSelection" | "providerInstanceId" | "remoteChild"
> & {
  readonly driver?: OrchestrationV2Subagent["driver"] | undefined;
};

const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const SHRINK = { flexShrink: 1 } as const;
const SEGMENT_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  flexShrink: 1,
} as const;
const DOT_LAYOUT = { width: 8, height: 8 } as const;
const HALO_LAYOUT = {
  width: 14,
  height: 14,
  alignItems: "center",
  justifyContent: "center",
} as const;

export function toneColor(theme: Theme, tone: SubagentRowTone): string {
  switch (tone) {
    case "queued":
      return theme.muted;
    case "working":
      return theme.working;
    case "completed":
      return theme.online;
    case "failed":
      return theme.closed;
    case "stopped":
      return theme.muted;
  }
}

/** apps/mobile's SubagentStatusDot in a sheet: a still, translucent ring marks a running agent. */
export function SubagentStatusDot(props: { readonly tone: SubagentRowTone }) {
  const theme = useTheme();
  const dot = (
    <View
      layout={DOT_LAYOUT}
      style={{ background: toneColor(theme, props.tone), cornerRadius: 4 }}
    />
  );
  return props.tone === "working" ? (
    <View layout={HALO_LAYOUT} style={{ background: theme.workingHalo, cornerRadius: 7 }}>
      {dot}
    </View>
  ) : (
    dot
  );
}

/** One segment of a row's metadata line. `shrink` lets it truncate when the line runs out of room. */
export function MetaText(props: {
  readonly children: string;
  readonly color?: string;
  readonly medium?: boolean;
  readonly shrink?: boolean;
}) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      fontWeight={props.medium === true ? "medium" : "regular"}
      color={props.color ?? theme.muted}
      numberOfLines={1}
      iosRenderer="label"
      {...(props.shrink === true ? { layout: SHRINK } : {})}
    >
      {props.children}
    </Text>
  );
}

export function MetaSeparator() {
  return <MetaText>·</MetaText>;
}

type ElapsedTiming = Parameters<typeof deriveSubagentElapsedMs>[0];

/** Elapsed time after a separator. Only this text re-renders while the agent runs. */
export function MetaElapsed(props: { readonly timing: ElapsedTiming }) {
  const m = useMessages();
  const running = isActiveSubagentStatus(props.timing.status);
  const nowMs = useElapsedClock(
    running && props.timing.startedAt ? Date.parse(props.timing.startedAt) : null,
  );
  const elapsedMs = deriveSubagentElapsedMs(props.timing, nowMs);
  return elapsedMs === null || (!running && elapsedMs === 0) ? null : (
    <>
      <MetaSeparator />
      <MetaText>
        {running ? formatLiveDuration(elapsedMs, m) : formatDuration(elapsedMs, m)}
      </MetaText>
    </>
  );
}

/**
 * The provider instance a subagent runs on. A task in a linked environment runs a provider
 * instance of that environment, and its own driver is only a "remote" label.
 */
export function useSubagentProvider(
  environmentId: EnvironmentId,
  subagent: Pick<MetaSubagent, "providerInstanceId" | "remoteChild" | "driver">,
) {
  const config = useAtomValue(
    serverEnvironment.configValueAtom(subagent.remoteChild?.environmentId ?? environmentId),
  );
  const providers = useMemo(
    () =>
      (config?.providers ?? []).map((candidate) => {
        const rawConfig = config?.settings.providerInstances[candidate.instanceId]?.config;
        const instanceConfig =
          rawConfig !== null && typeof rawConfig === "object"
            ? (rawConfig as Readonly<Record<string, unknown>>)
            : null;
        const agentId = instanceConfig?.source === "local" ? undefined : instanceConfig?.agentId;
        return {
          ...candidate,
          driverKind: candidate.driver,
          accentColor: normalizeProviderAccentColor(candidate.accentColor),
          acpRegistryAgentId: typeof agentId === "string" ? agentId.trim() || undefined : undefined,
        };
      }),
    [config],
  );
  const provider = providers.find(
    (candidate) => candidate.instanceId === subagent.providerInstanceId,
  );
  return {
    provider,
    showBadge: provider !== undefined && shouldShowInstanceBadge(provider, providers),
    driver: provider?.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
}

export type SubagentProvider = ReturnType<typeof useSubagentProvider>;

export function SubagentProviderMark(props: {
  readonly provider: SubagentProvider;
  readonly size: number;
}) {
  const theme = useTheme();
  const { provider, showBadge, driver } = props.provider;
  const name = provider ? resolveProviderInstanceDisplayName(provider) : null;
  return showBadge && provider && name !== null ? (
    <ProviderInstanceIcon
      driver={provider.driver}
      iconUrl={provider.iconUrl}
      size={props.size}
      displayName={name}
      accentColor={provider.accentColor}
      showBadge
    />
  ) : driver === undefined ? (
    <Icon name="cpu" size={props.size - 1} color={theme.iconMuted} />
  ) : (
    <ProviderIcon driver={driver} iconUrl={provider?.iconUrl} size={props.size} />
  );
}

/** The provider's icon, then its name and the given labels as one truncating line. */
export function SubagentProviderSegment(props: {
  readonly provider: SubagentProvider;
  readonly labels: ReadonlyArray<string>;
}) {
  const { provider } = props.provider;
  const name = provider ? resolveProviderInstanceDisplayName(provider) : null;
  return (
    <View layout={SEGMENT_LAYOUT}>
      <SubagentProviderMark provider={props.provider} size={12} />
      <MetaText shrink>{[...(name === null ? [] : [name]), ...props.labels].join(" · ")}</MetaText>
    </View>
  );
}

/** Provider, model and workspace, as segments of a metadata line the caller lays out. */
export function SubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: MetaSubagent;
}) {
  const { environmentId, subagent } = props;
  const theme = useTheme();
  const m = useMessages();
  const subagentProvider = useSubagentProvider(environmentId, subagent);
  const { provider } = subagentProvider;
  const parent = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, subagent.threadId)),
  );
  const child = useAtomValue(
    subagent.childThreadId === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(
          scopeThreadRef(environmentId, subagent.childThreadId),
        ),
  );
  const parentProject = useAtomValue(projectAtomOrNone(environmentId, parent?.projectId));
  const childProject = useAtomValue(projectAtomOrNone(environmentId, child?.projectId));
  const selection = subagent.modelSelection;
  const { modelLabel, modelSlug, workspace } = resolveSubagentMetadata(
    {
      model: subagent.model,
      modelSelection: selection,
      provider,
      parentThread: parent,
      childThread: child,
      parentProject,
      childProject,
    },
    m,
  );
  const branchLabel = m(msg({ context: "field label" })`Branch`);
  const effort = formatSubagentEffort({ modelSlug, modelSelection: selection, provider });
  return (
    <>
      <SubagentProviderSegment
        provider={subagentProvider}
        labels={[modelLabel, ...(effort ? [effort] : [])]}
      />
      {workspace.map(({ label, value }) => (
        <View key={label} layout={SEGMENT_LAYOUT}>
          <MetaSeparator />
          <Icon
            name={label === branchLabel ? "arrow.triangle.branch" : "folder"}
            size={11}
            color={theme.iconMuted}
          />
          <MetaText shrink>{value}</MetaText>
        </View>
      ))}
    </>
  );
}
