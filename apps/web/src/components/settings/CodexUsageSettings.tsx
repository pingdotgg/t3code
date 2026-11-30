import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { OpenAI } from "../Icons";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { UsageLimitsSection } from "../usage/UsageLimits";
import { PROVIDER_ORDER } from "../usage/usageProviders";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsSection } from "./settingsLayout";

const HIDDEN_PROVIDERS = new Set(PROVIDER_ORDER.filter((provider) => provider !== "codex"));

export function CodexUsageSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const connected = presentations.get(environmentId)?.connection.phase === "connected";
  const hasCodex =
    presentations
      .get(environmentId)
      ?.serverConfig?.providers.some((provider) => provider.driver === "codex") ?? false;

  const refresh = (automatic: boolean) =>
    settlePromise(() =>
      refreshUsageLimits(
        environmentId,
        () => refreshProviders({ environmentId, input: { limitsOnly: true } }),
        automatic,
      ),
    ).finally(() => setNow(Date.now()));

  const autoRefresh = useEffectEvent(() => {
    void refresh(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- limits are fetched from the server when the panel opens
  useEffect(() => {
    if (connected && hasCodex) autoRefresh();
  }, [connected, hasCodex]);

  if (!hasCodex) return null;

  return (
    <SettingsSection
      {...searchableSetting("codex-usage")}
      title={gt("ChatGPT usage")}
      icon={<OpenAI className="size-4 shrink-0" aria-hidden="true" />}
      variant="plain"
      headerAction={
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Refresh limits")}
          aria-busy={refreshing}
          disabled={refreshing || !connected}
          onClick={() => {
            setRefreshing(true);
            void refresh(false).finally(() => setRefreshing(false));
          }}
        >
          <RefreshIcon size="sm" refreshing={refreshing} />
        </Button>
      }
    >
      <div className="px-3 py-2 sm:px-4">
        <UsageLimitsSection
          selectedEnvironmentIds={new Set([environmentId])}
          hiddenProviders={HIDDEN_PROVIDERS}
          now={now}
        />
      </div>
    </SettingsSection>
  );
}
