import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type OrchestrationV2ProviderFailureClass,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { type Dispatch, type SetStateAction, useState } from "react";
import { getDefaultServerModel } from "../../providerModels";
import { useQuietThreadShellsSelect } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  dismissProviderStatusBannerForSession,
  providerStatusBannerItem,
} from "./ProviderStatusBanner";
import { dismissThreadErrorBannerForSession, threadErrorBannerItem } from "./ThreadErrorBanner";
import {
  countRecentProviderThreads,
  isLowLimitDismissed,
  lowLimitBannerItem,
  readLowLimitDismissals,
  resolveLowLimitSignal,
  resolveLowLimitSwitchTarget,
} from "./ComposerUsageLimits";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Provider, run-error, and limit notices share the composer's tray status line. */
export function useChatBannerLane(input: {
  readonly environmentId: EnvironmentId;
  readonly activeProviderStatus: ServerProvider | null;
  readonly selectedModel: string | undefined;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly canSwitchProvider: boolean;
  readonly providerStatus: ServerProvider | null;
  readonly providerStatusDismissalKey: string | null;
  readonly onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  readonly onOpenTerminal: () => void;
  readonly onProviderModelSelect: (instanceId: ProviderInstanceId, model: string) => void;
  readonly limitsAvailable: boolean;
  readonly threadId: ThreadId | null;
  readonly threadError: string | null;
  readonly threadErrorClass: OrchestrationV2ProviderFailureClass | null;
  readonly threadErrorCode: string | null;
  readonly threadErrorBannerKey: string | null;
  readonly onRetry: (() => void) | null;
  readonly retrying: boolean;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly setThreadErrorBannerDismissTick: Dispatch<SetStateAction<number>>;
}) {
  const {
    environmentId,
    activeProviderStatus,
    providerStatuses,
    usageLimitSources,
    canSwitchProvider,
    providerStatus,
    providerStatusDismissalKey,
    onOpenProviderSetup,
    onOpenTerminal,
    onProviderModelSelect,
    limitsAvailable,
    threadId,
    threadError,
    threadErrorClass,
    threadErrorCode,
    threadErrorBannerKey,
    onRetry,
    retrying,
    setThreadError,
    setThreadErrorBannerDismissTick,
  } = input;
  const messages = useMessages();
  const [lowLimitDismissals, setLowLimitDismissals] = useState(readLowLimitDismissals);
  const { environments } = useEnvironments();
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const environmentLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  const lowLimitSignal = resolveLowLimitSignal(
    activeProviderStatus,
    providerStatuses,
    usageLimitSources,
    environmentId,
    input.selectedModel ??
      (activeProviderStatus
        ? getDefaultServerModel([activeProviderStatus], activeProviderStatus.driver)
        : undefined),
  );
  const lowLimitVisible =
    lowLimitSignal !== null && !isLowLimitDismissed(lowLimitDismissals, lowLimitSignal);
  const switchOffered = lowLimitVisible && activeProviderStatus !== null && canSwitchProvider;
  // Thread shells are read only for a shown notice, and only a new target renders.
  const lowLimitSwitchTargetId = useQuietThreadShellsSelect(
    (threads) =>
      activeProviderStatus === null
        ? null
        : (resolveLowLimitSwitchTarget(
            activeProviderStatus,
            providerStatuses,
            countRecentProviderThreads(threads, environmentId),
          )?.instanceId ?? null),
    switchOffered,
  );
  const lowLimitSwitchTarget = switchOffered
    ? (providerStatuses.find((provider) => provider.instanceId === lowLimitSwitchTargetId) ?? null)
    : null;
  const items: ComposerBannerStackItem[] = [];
  const providerItem = providerStatusBannerItem({
    environmentId,
    environmentLabel,
    canManageProviders,
    status: providerStatus,
    onDismiss: () => dismissProviderStatusBannerForSession(providerStatusDismissalKey),
    onOpenProviderSetup,
    onOpenTerminal,
    resolve: messages,
  });
  if (providerItem) items.push(providerItem);
  const errorItem = threadErrorBannerItem(
    {
      bannerKey: threadErrorBannerKey,
      error: threadError,
      errorClass: threadErrorClass,
      errorCode: threadErrorCode,
      onRetry,
      retrying,
      onDismiss: () => {
        if (threadId !== null) setThreadError(threadId, null);
        dismissThreadErrorBannerForSession(threadErrorBannerKey);
        setThreadErrorBannerDismissTick((tick) => tick + 1);
      },
    },
    messages,
  );
  if (errorItem) items.push(errorItem);
  if (lowLimitVisible && lowLimitSignal !== null) {
    items.push(
      lowLimitBannerItem({
        signal: lowLimitSignal,
        switchTarget: lowLimitSwitchTarget,
        onSwitch: (target) =>
          onProviderModelSelect(target.instanceId, getDefaultServerModel([target], target.driver)),
        limits:
          limitsAvailable && activeProviderStatus !== null
            ? {
                environmentId,
                instanceId: activeProviderStatus.instanceId,
                providers: providerStatuses,
                sources: usageLimitSources,
              }
            : null,
        onDismissed: setLowLimitDismissals,
        resolve: messages,
      }),
    );
  }
  return items;
}
