import { msg, useGT, useMessages } from "gt-react";
import { m } from "~/i18n/messages";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ScopedThreadRef,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { collectProviderUsageLimits, hasProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as Schema from "effect/Schema";
import { useState, useSyncExternalStore } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useEnvironment } from "../../state/environments";
import { providerClients } from "../settings/providerDriverMeta";
import { toastManager } from "../ui/toast";
import { usageLimitsBannerItem, usageNearLimitBannerItem } from "./ComposerUsageLimits";
import { resolveThreadDetailsVisibility } from "./threadDetailsItems";
import {
  composerUsageFallback,
  liveUsageMeterDismissals,
  usageMeterDismissKey,
  usageMeterModel,
} from "./usageMeter.logic";

const USAGE_DISMISSALS_KEY = "t3code:usage-meter-dismissals:v1";
const UsageMeterDismissalsSchema = Schema.Array(Schema.String);
const EMPTY_DISMISSALS: readonly string[] = [];
const DETAILS_PANEL_SELECTOR = "[data-thread-details-panel]";
const noPanelOnScreen = () => false;
const subscribeToNoPanel = () => () => {};

function containsDetailsPanel(node: Node): boolean {
  return (
    node instanceof Element &&
    (node.matches(DETAILS_PANEL_SELECTOR) || node.querySelector(DETAILS_PANEL_SELECTOR) !== null)
  );
}

function subscribeToDetailsPanel(onChange: () => void) {
  const observer = new MutationObserver((records) => {
    if (
      records.some(
        ({ addedNodes, removedNodes }) =>
          Array.from(addedNodes).some(containsDetailsPanel) ||
          Array.from(removedNodes).some(containsDetailsPanel),
      )
    ) {
      onChange();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

function useUsageMeterOnScreen(threadRef: ScopedThreadRef, canWarn: boolean): boolean {
  const meterVisible = useClientSettings(
    (settings) => resolveThreadDetailsVisibility(settings).usageMeter,
  );
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const watch = canWarn && meterVisible && (inlineOpen || popoverOpen);

  // The inline preference stays open when the canvas can only show a popover.
  return useSyncExternalStore(
    watch ? subscribeToDetailsPanel : subscribeToNoPanel,
    () => {
      if (!watch) return false;
      const key = CSS.escape(`details:${threadRef.environmentId}:${threadRef.threadId}`);
      const card = `[data-workspace-focus-key=${key}]`;
      return (
        (inlineOpen &&
          document.querySelector(`${card}[data-thread-details-panel="inline"]`) !== null) ||
        (popoverOpen &&
          document.querySelector(`${card} [data-thread-details-panel="popover"]`) !== null)
      );
    },
    noPanelOnScreen,
  );
}

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly threadKey: string;
  readonly panelKey: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providerDriver: ServerProvider["driver"] | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const {
    environmentId,
    threadRef,
    threadKey,
    panelKey,
    providerInstanceId,
    model,
    providerDriver,
    providers,
    sources,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const environmentConnected =
    useEnvironment(threadRef.environmentId)?.connection.phase === "connected";
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [storedDismissals, setDismissals] = useLocalStorage(
    USAGE_DISMISSALS_KEY,
    EMPTY_DISMISSALS,
    UsageMeterDismissalsSchema,
  );
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const report =
    panel !== null && panelKey !== null && panel.key === panelKey && providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, panel.now, model)
      : null;
  const explicitBanner =
    report !== null && panel !== null
      ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
        usageLimitsBannerItem(
          `usage-limits:${panel.key}:${panel.now}`,
          report,
          environmentId,
          () => setPanel(null),
          messages,
        )
      : null;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const explicitPanelVisible = explicitBanner !== null;
  let meterModel: ReturnType<typeof usageMeterModel> | null = null;
  if (!explicitPanelVisible && provider !== undefined) {
    const usage = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
    const account = usage?.accounts.find((entry) => entry.instanceId === provider.instanceId);
    meterModel = usageMeterModel(
      {
        limits: account?.limits ?? provider.usageLimits,
        environmentConnected,
        now,
      },
      messages,
    );
  }
  const nearLimit = composerUsageFallback({
    model: meterModel,
    providerInstanceId,
    meterOnScreen: false,
    dismissed: liveUsageMeterDismissals(storedDismissals, now),
    now,
  });
  const meterOnScreen = useUsageMeterOnScreen(threadRef, nearLimit !== null);
  let banner = explicitBanner;
  if (nearLimit !== null && !meterOnScreen && provider !== undefined) {
    const dismissalKey = usageMeterDismissKey(provider.instanceId, nearLimit);
    const window = nearLimit.shortLabel;
    const count = Number.parseInt(window, 10);
    const dismissLabel =
      nearLimit.resetsAt === null
        ? gt("Dismiss usage warning")
        : nearLimit.lengthLabel === null
          ? gt("Dismiss until the {window} window resets", { window })
          : window.endsWith("h")
            ? gt("Dismiss until the {count}-hour window resets", { count })
            : gt("Dismiss until the {count}-day window resets", { count });
    banner = usageNearLimitBannerItem({
      id: `usage-near-limit:${dismissalKey}`,
      title: gt("{provider} usage · {window} at {used}%", {
        provider: providerClients.get(provider.driver)?.label ?? String(provider.driver),
        window,
        used: nearLimit.usedPercent,
      }),
      description:
        nearLimit.resetsAt === null
          ? gt("Reset time unavailable")
          : gt("Resets in {duration}", {
              duration: formatDuration(nearLimit.resetsAt - now, messages),
            }),
      dismissLabel,
      onDismiss: () =>
        setDismissals((current) => [
          ...new Set([...liveUsageMeterDismissals(current, now), dismissalKey]),
        ]),
    });
  }
  // Intercept /usage-limits only when Limits has selected-provider data.
  const offered =
    providerDriver !== null && hasProviderUsageLimits(providerDriver, providers, sources);

  const open = useStableCallback(() => {
    const now = Date.now();
    const nextReport =
      providerInstanceId !== null && panelKey !== null
        ? collectProviderUsageLimits(providerInstanceId, providers, sources, now, model)
        : null;
    if (nextReport && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now });
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: m(msg("Usage limits are unavailable for this provider")),
    });
    return false;
  });
  // Async responses may clear only their originating thread's panel.
  const clearFor = useStableCallback((originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    ),
  );

  return { banner, offered, open, clearFor };
}
