import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, T, useMessages, Var } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { useEnvironmentServerConfig, useProject, useThreadShell } from "../../state/entities";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { WorkLogIconSlot } from "./work-log-layout";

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

/**
 * The provider instance a subagent runs on. A task in a linked environment runs a provider
 * instance of that environment, and its own driver is only a "remote" label.
 */
export function useSubagentProvider(
  environmentId: EnvironmentId,
  subagent: Pick<SubagentRowSubagent, "providerInstanceId" | "remoteChild" | "driver">,
) {
  const config = useEnvironmentServerConfig(subagent.remoteChild?.environmentId ?? environmentId);
  const providers = (config?.providers ?? []).map((candidate) => {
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

function useSubagentProviderPresentation(
  environmentId: EnvironmentId,
  subagent: Pick<
    SubagentRowSubagent,
    "driver" | "model" | "modelSelection" | "providerInstanceId" | "remoteChild"
  >,
) {
  const { provider, showBadge, driver } = useSubagentProvider(environmentId, subagent);
  const modelSlug = subagent.model ?? subagent.modelSelection?.model ?? null;
  const catalogModel =
    modelSlug === null
      ? undefined
      : provider?.models.find((candidate) => candidate.slug === modelSlug);
  const shortModelName =
    modelSlug === null
      ? null
      : ((catalogModel ? resolveModelShortName(catalogModel, provider?.driver) : undefined) ??
        catalogModel?.name ??
        formatModelSlugName(modelSlug));
  const effort = formatSubagentEffort({
    modelSlug,
    modelSelection: subagent.modelSelection,
    provider,
  });
  return {
    provider,
    showBadge,
    driver,
    compactModelLabel: shortModelName
      ? effort
        ? `${shortModelName} ${effort}`
        : shortModelName
      : null,
  };
}

function SubagentStatusGlyph({ status }: { readonly status: OrchestrationV2Subagent["status"] }) {
  return (
    <View className="h-4 w-4 shrink-0 items-center justify-center">
      {isActiveSubagentStatus(status) ? (
        <AppActivityIndicator
          size="small"
          colorClassName="accent-icon-muted"
          style={{ transform: [{ scale: 0.6 }] }}
        />
      ) : status === "completed" ? (
        <SymbolView
          name="checkmark"
          size={11}
          weight="semibold"
          tintColorClassName="accent-adaptive-emerald-600-400"
          type="monochrome"
        />
      ) : status === "failed" ? (
        <SymbolView
          name="xmark"
          size={11}
          weight="semibold"
          tintColorClassName="accent-adaptive-rose-600-400"
          type="monochrome"
        />
      ) : (
        <View className="h-1.5 w-1.5 rounded-full bg-foreground-muted" />
      )}
    </View>
  );
}

/** Single-line timeline row matching web's SubagentTimelineLink: bare logo, title, model, time, status glyph. */
export function SubagentTimelineRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
  readonly elapsed: ReactNode;
  readonly canOpenRemote?: boolean;
}) {
  const messages = useMessages();
  const presentation = resolveSubagentRowPresentation(
    props.subagent,
    props.canOpenRemote,
    messages,
  );
  const { provider, showBadge, driver, compactModelLabel } = useSubagentProviderPresentation(
    props.environmentId,
    props.subagent,
  );
  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-2 pr-1">
      <WorkLogIconSlot>
        {showBadge && provider !== undefined ? (
          <ProviderInstanceIcon
            provider={provider.driver}
            iconUrl={provider.iconUrl}
            size={16}
            displayName={resolveProviderInstanceDisplayName(provider)}
            accentColor={provider.accentColor}
            showBadge
          />
        ) : driver === undefined ? (
          <SymbolView name="robot" size={14} tintColorClassName="accent-icon-muted" />
        ) : (
          <ProviderIcon provider={driver} iconUrl={provider?.iconUrl} size={16} />
        )}
      </WorkLogIconSlot>
      <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          className="min-w-0 shrink font-t3-medium text-sm text-foreground"
        >
          {presentation.title}
        </Text>
        {presentation.runsOn !== null ? (
          <Text numberOfLines={1} className="shrink-0 text-xs text-foreground-muted">
            <T>
              on <Var>{presentation.runsOn}</Var>
            </T>
          </Text>
        ) : null}
      </View>
      {compactModelLabel ? (
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          className="max-w-[116px] shrink text-xs text-foreground-muted"
        >
          {compactModelLabel}
        </Text>
      ) : null}
      {props.elapsed}
      <SubagentStatusGlyph status={props.subagent.status} />
    </View>
  );
}

/** The provider's icon, then its name and the given labels as one truncating line. */
export function SubagentProviderSegment(props: {
  readonly provider: SubagentProvider;
  readonly labels: ReadonlyArray<string>;
}) {
  const { provider, showBadge, driver } = props.provider;
  const name = provider ? resolveProviderInstanceDisplayName(provider) : null;
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1.5">
      {showBadge && provider ? (
        <ProviderInstanceIcon
          provider={provider.driver}
          iconUrl={provider.iconUrl}
          size={12}
          displayName={resolveProviderInstanceDisplayName(provider)}
          accentColor={provider.accentColor}
          showBadge
        />
      ) : driver === undefined ? (
        <SymbolView name="robot" size={11} tintColorClassName="accent-icon-muted" />
      ) : (
        <ProviderIcon provider={driver} iconUrl={provider?.iconUrl} size={12} />
      )}
      <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
        {[...(name === null ? [] : [name]), ...props.labels].join(" · ")}
      </Text>
    </View>
  );
}

/** Provider, model and workspace, as segments of a metadata line the caller lays out. */
export function SubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
}) {
  const { environmentId, subagent } = props;
  const messages = useMessages();
  const subagentProvider = useSubagentProvider(environmentId, subagent);
  const { provider } = subagentProvider;
  const parent = useThreadShell(scopeThreadRef(environmentId, subagent.threadId))?.source;
  const child = useThreadShell(
    subagent.childThreadId === null ? null : scopeThreadRef(environmentId, subagent.childThreadId),
  )?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(child ? scopeProjectRef(environmentId, child.projectId) : null);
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
