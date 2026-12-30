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
import {
  subagentChildThreadRef,
  withCurrentSubagentModel,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ComponentProps, useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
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
  readonly origin?: OrchestrationV2Subagent["origin"] | undefined;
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

/** Elapsed time after a separator. Only active rows subscribe to the live clock. */
export function MetaElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly timing: ElapsedTiming;
}) {
  if (isActiveSubagentStatus(props.timing.status)) {
    return <LiveMetaElapsed environmentId={props.environmentId} timing={props.timing} />;
  }
  return <SettledMetaElapsed timing={props.timing} />;
}

function SettledMetaElapsed(props: { readonly timing: ElapsedTiming }) {
  const m = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(props.timing, 0);
  return elapsedMs === null || elapsedMs === 0 ? null : (
    <>
      <MetaSeparator />
      <MetaText>{formatDuration(elapsedMs, m)}</MetaText>
    </>
  );
}

function LiveMetaElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly timing: ElapsedTiming;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useElapsedClock(
    props.environmentId,
    props.timing.startedAt ? Date.parse(props.timing.startedAt) : null,
  );
  const elapsedMs = deriveSubagentElapsedMs(props.timing, nowMs);
  return elapsedMs === null ? null : (
    <>
      <MetaSeparator />
      <MetaText>{formatLiveDuration(elapsedMs, m, locale)}</MetaText>
    </>
  );
}

function normalizeServerProviders(config: ServerConfig | null | undefined) {
  return (config?.providers ?? []).map((candidate) => {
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
  });
}

export interface SubagentProviderLookup {
  readonly byInstanceId: ReadonlyMap<
    ProviderInstanceId,
    {
      readonly provider: ReturnType<typeof normalizeServerProviders>[number];
      readonly showBadge: boolean;
    }
  >;
}

/** Precomputes normalized provider entries and instance badge flags once per server config. */
export function buildSubagentProviderLookup(
  config: ServerConfig | null | undefined,
): SubagentProviderLookup {
  const providers = normalizeServerProviders(config);
  const byInstanceId = new Map<
    ProviderInstanceId,
    { readonly provider: (typeof providers)[number]; readonly showBadge: boolean }
  >();
  for (const provider of providers) {
    byInstanceId.set(provider.instanceId, {
      provider,
      showBadge: shouldShowInstanceBadge(provider, providers),
    });
  }
  return { byInstanceId };
}

export function resolveSubagentProviderFromLookup(
  lookup: SubagentProviderLookup,
  subagent: Pick<MetaSubagent, "providerInstanceId" | "remoteChild" | "driver">,
) {
  const entry = lookup.byInstanceId.get(subagent.providerInstanceId);
  return {
    provider: entry?.provider,
    showBadge: entry?.showBadge ?? false,
    driver:
      entry?.provider.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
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
  const providers = useMemo(() => normalizeServerProviders(config), [config]);
  const provider = providers.find(
    (candidate) => candidate.instanceId === subagent.providerInstanceId,
  );
  return {
    provider,
    showBadge: provider !== undefined && shouldShowInstanceBadge(provider, providers),
    driver: provider?.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
}

const selectModelSelection = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.modelSelection;
const selectInstanceId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.modelSelection.instanceId;

/** The provider instance a subagent's thread uses now; see withCurrentSubagentModel. */
export function useCurrentSubagentInstanceId(
  environmentId: EnvironmentId,
  subagent: Pick<
    OrchestrationV2Subagent,
    "origin" | "providerInstanceId" | "childThreadId" | "remoteChild"
  >,
): ProviderInstanceId {
  const childRef =
    subagent.origin === "app_owned" ? subagentChildThreadRef(environmentId, subagent) : null;
  return (
    useAtomValue(
      childRef === null
        ? NO_THREAD_SHELL_ATOM
        : environmentThreadShells.quietThreadShellAtom(childRef),
      selectInstanceId,
    ) ?? subagent.providerInstanceId
  );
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

export interface HoistedSubagentMetadataContext {
  readonly providerLookup: SubagentProviderLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
}

/** Provider, model and workspace, as segments of a metadata line the caller lays out. */
export function SubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: MetaSubagent;
  readonly hoisted?: HoistedSubagentMetadataContext;
}) {
  const { hoisted, subagent } = props;
  if (hoisted === undefined) return <SubscribedSubagentMetadataSegments {...props} />;
  const shells = {
    parent: hoisted.parentShell ?? undefined,
    child: hoisted.childShell ?? undefined,
    parentProject: hoisted.parentShell
      ? (hoisted.projectsById.get(hoisted.parentShell.projectId) ?? null)
      : null,
    childProject: hoisted.childShell
      ? (hoisted.projectsById.get(hoisted.childShell.projectId) ?? null)
      : null,
  };
  // A linked environment's task runs a provider of that environment, outside the screen's lookup.
  return subagent.remoteChild === undefined ? (
    <ResolvedSubagentMetadataSegments
      subagent={subagent}
      subagentProvider={resolveSubagentProviderFromLookup(hoisted.providerLookup, subagent)}
      {...shells}
    />
  ) : (
    <RemoteSubagentMetadataSegments
      environmentId={props.environmentId}
      subagent={subagent}
      {...shells}
    />
  );
}

function RemoteSubagentMetadataSegments(
  props: Omit<ComponentProps<typeof ResolvedSubagentMetadataSegments>, "subagentProvider"> & {
    readonly environmentId: EnvironmentId;
  },
) {
  const { environmentId, ...rest } = props;
  const childRef = subagentChildThreadRef(environmentId, props.subagent);
  const modelSelection = useAtomValue(
    childRef === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(childRef),
    selectModelSelection,
  );
  const subagent = withCurrentSubagentModel(
    props.subagent,
    modelSelection === null ? null : { modelSelection },
  );
  return (
    <ResolvedSubagentMetadataSegments
      {...rest}
      subagent={subagent}
      subagentProvider={useSubagentProvider(environmentId, subagent)}
    />
  );
}

function SubscribedSubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: MetaSubagent;
}) {
  const { environmentId, subagent } = props;
  const subagentProvider = useSubagentProvider(environmentId, subagent);
  const parent = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, subagent.threadId)),
  )?.source;
  const child = useAtomValue(
    subagent.childThreadId === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(environmentId, subagent.childThreadId),
        ),
  )?.source;
  const parentProject = useAtomValue(projectAtomOrNone(environmentId, parent?.projectId));
  const childProject = useAtomValue(projectAtomOrNone(environmentId, child?.projectId));
  return (
    <ResolvedSubagentMetadataSegments
      subagent={subagent}
      subagentProvider={subagentProvider}
      parent={parent}
      child={child}
      parentProject={parentProject}
      childProject={childProject}
    />
  );
}

function ResolvedSubagentMetadataSegments(props: {
  readonly subagent: MetaSubagent;
  readonly subagentProvider: SubagentProvider;
  readonly parent: OrchestrationV2ThreadShell | undefined;
  readonly child: OrchestrationV2ThreadShell | undefined;
  readonly parentProject: OrchestrationProjectShell | null;
  readonly childProject: OrchestrationProjectShell | null;
}) {
  const { subagent, subagentProvider, parent, child, parentProject, childProject } = props;
  const theme = useTheme();
  const m = useMessages();
  const { provider } = subagentProvider;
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
