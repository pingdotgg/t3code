import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  instanceHubs,
} from "@t3tools/shared/usageLimits";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { usageLimitsRefresh } from "../../state/usage";
import { toastManager } from "../ui/toast";
import { usageLimitsBannerItem } from "./ComposerUsageLimits";

const noLiveProvidersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(null);

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly providerEnvironmentId: EnvironmentId | undefined;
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
    providerEnvironmentId,
    threadKey,
    panelKey,
    providerInstanceId,
    model,
    providerDriver,
    providers,
    sources,
  } = input;
  const messages = useMessages();
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly openedAt: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const activePanel =
    panel !== null && panelKey !== null && panel.key === panelKey && providerInstanceId !== null
      ? panel
      : null;
  // `providers` ignores checkedAt; read the raw timestamps only while the panel is open.
  const liveProvidersAtom =
    providerEnvironmentId === undefined
      ? null
      : serverEnvironment.providersValueAtom(providerEnvironmentId);
  const liveProviders =
    useAtomValue(
      activePanel !== null && liveProvidersAtom !== null ? liveProvidersAtom : noLiveProvidersAtom,
    ) ?? providers;
  const report =
    activePanel !== null && providerInstanceId !== null
      ? collectProviderUsageLimits(
          providerInstanceId,
          liveProviders,
          sources,
          activePanel.openedAt,
          model,
        )
      : null;
  const banner =
    report !== null && activePanel !== null
      ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
        usageLimitsBannerItem(
          `usage-limits:${activePanel.key}:${activePanel.openedAt}`,
          report,
          environmentId,
          () => setPanel(null),
          messages,
        )
      : null;
  // Intercept /usage-limits only when Limits has selected-provider data.
  const offered =
    providerDriver !== null && hasProviderUsageLimits(providerDriver, providers, sources);

  const open = useStableCallback(() => {
    const openedAt = Date.now();
    const live =
      (liveProvidersAtom === null ? null : appAtomRegistry.get(liveProvidersAtom)) ?? providers;
    const nextReport =
      providerInstanceId !== null && panelKey !== null
        ? collectProviderUsageLimits(providerInstanceId, live, sources, openedAt, model)
        : null;
    if (nextReport && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, openedAt });
      if (providerEnvironmentId !== undefined && providerInstanceId !== null) {
        const selectedProvider = live.find(
          (provider) => provider.instanceId === providerInstanceId,
        );
        const needsFullLimitsRefresh =
          (selectedProvider !== undefined && instanceHubs(selectedProvider, sources).length > 0) ||
          nextReport.accounts.some(
            (account) =>
              account.sourceLabel !== undefined || account.instanceId !== providerInstanceId,
          ) ||
          nextReport.notices.length > 0;
        void usageLimitsRefresh.refreshEnvironmentLimits(appAtomRegistry, providerEnvironmentId, {
          automatic: true,
          ...(needsFullLimitsRefresh ? {} : { instanceId: providerInstanceId }),
        });
      }
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: messages(msg("Usage limits are unavailable for this provider")),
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
