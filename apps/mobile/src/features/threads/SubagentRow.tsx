import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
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
import { msg, T, useMessages, Var } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import {
  useEnvironmentServerConfig,
  useProject,
  useQuietThreadShell,
  useQuietThreadShellSelector,
} from "../../state/entities";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

type SubagentRowSubagent = Pick<
  OrchestrationV2Subagent,
  | "threadId"
  | "childThreadId"
  | "model"
  | "modelSelection"
  | "providerInstanceId"
  | "title"
  | "prompt"
  | "status"
  | "progress"
  | "result"
  | "remoteChild"
> & {
  readonly driver?: OrchestrationV2Subagent["driver"] | undefined;
  readonly origin?: OrchestrationV2Subagent["origin"] | undefined;
};

export function SubagentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
  readonly elapsed: ReactNode;
  /** The task runs in a linked environment this app is connected to. */
  readonly canOpenRemote?: boolean;
}) {
  const messages = useMessages();
  const presentation = resolveSubagentRowPresentation(
    props.subagent,
    props.canOpenRemote,
    messages,
  );
  const detail = presentation.detail;
  return (
    <View className="flex-row gap-3">
      <View className="h-5 justify-center">
        <SubagentStatusDot tone={presentation.tone} placement="sheet" />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-t3-medium text-sm text-foreground"
            >
              {presentation.title}
            </Text>
            <Text
              accessibilityElementsHidden
              importantForAccessibility="no"
              className="shrink-0 text-xs text-foreground-muted"
            >
              ·
            </Text>
            <Text
              className={cn(
                "shrink-0 text-xs font-t3-medium",
                SUBAGENT_TONE_TEXT_CLASS[presentation.tone],
              )}
            >
              {presentation.statusLabel}
            </Text>
            {presentation.runsOn !== null ? (
              <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                <T>
                  on <Var>{presentation.runsOn}</Var>
                </T>
              </Text>
            ) : null}
          </View>
          {props.elapsed}
          {presentation.canOpenThread ? (
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
          ) : null}
        </View>
        <SubagentMetadata environmentId={props.environmentId} subagent={props.subagent} />
        {detail ? (
          <Text
            numberOfLines={3}
            className={cn(
              "text-xs text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function SubagentMetadata(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
}) {
  return (
    <View className="min-w-0 flex-row items-center gap-1.5">
      <SubagentMetadataSegments {...props} />
    </View>
  );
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
  subagent: Pick<SubagentRowSubagent, "providerInstanceId" | "remoteChild" | "driver">,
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
  subagent: Pick<SubagentRowSubagent, "providerInstanceId" | "remoteChild" | "driver">,
) {
  const config = useEnvironmentServerConfig(subagent.remoteChild?.environmentId ?? environmentId);
  const providers = normalizeServerProviders(config);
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
  return useQuietThreadShellSelector(childRef, selectInstanceId) ?? subagent.providerInstanceId;
}

export type SubagentProvider = ReturnType<typeof useSubagentProvider>;

export function SubagentProviderMark(props: {
  readonly provider: SubagentProvider;
  readonly size: number;
}) {
  const { provider, showBadge, driver } = props.provider;
  return showBadge && provider ? (
    <ProviderInstanceIcon
      provider={provider.driver}
      iconUrl={provider.iconUrl}
      size={props.size}
      displayName={resolveProviderInstanceDisplayName(provider)}
      accentColor={provider.accentColor}
      showBadge
    />
  ) : driver === undefined ? (
    <SymbolView name="robot" size={props.size - 1} tintColorClassName="accent-icon-muted" />
  ) : (
    <ProviderIcon provider={driver} iconUrl={provider?.iconUrl} size={props.size} />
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
    <View className="min-w-0 shrink flex-row items-center gap-1.5">
      <SubagentProviderMark provider={props.provider} size={12} />
      <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
        {[...(name === null ? [] : [name]), ...props.labels].join(" · ")}
      </Text>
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
  readonly subagent: SubagentRowSubagent;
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
  const modelSelection = useQuietThreadShellSelector(childRef, selectModelSelection);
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
  readonly subagent: SubagentRowSubagent;
}) {
  const { environmentId, subagent } = props;
  const subagentProvider = useSubagentProvider(environmentId, subagent);
  const parent = useQuietThreadShell(scopeThreadRef(environmentId, subagent.threadId))?.source;
  const child = useQuietThreadShell(
    subagent.childThreadId === null ? null : scopeThreadRef(environmentId, subagent.childThreadId),
  )?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(child ? scopeProjectRef(environmentId, child.projectId) : null);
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
  readonly subagent: SubagentRowSubagent;
  readonly subagentProvider: SubagentProvider;
  readonly parent: OrchestrationV2ThreadShell | undefined;
  readonly child: OrchestrationV2ThreadShell | undefined;
  readonly parentProject: OrchestrationProjectShell | null;
  readonly childProject: OrchestrationProjectShell | null;
}) {
  const { subagent, subagentProvider, parent, child, parentProject, childProject } = props;
  const messages = useMessages();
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
    messages,
  );
  const branchLabel = messages(msg({ context: "field label" })`Branch`);
  const effort = formatSubagentEffort({ modelSlug, modelSelection: selection, provider });
  return (
    <>
      <SubagentProviderSegment
        provider={subagentProvider}
        labels={[modelLabel, ...(effort ? [effort] : [])]}
      />
      {workspace.map(({ label, value }) => (
        // Preserve the label against flattening without making it a separate accessibility stop.
        <View
          key={label}
          collapsable={false}
          accessibilityLabel={`${label}: ${value}`}
          className="min-w-0 shrink flex-row items-center gap-1.5"
        >
          <Text className="text-xs text-foreground-muted">·</Text>
          <SymbolView
            name={label === branchLabel ? "arrow.triangle.branch" : "folder"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
          <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
            {value}
          </Text>
        </View>
      ))}
    </>
  );
}
