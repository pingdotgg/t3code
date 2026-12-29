import {
  CodexCliNoticeDismissals,
  hideCodexCliNotice,
  showsCodexCliNotice,
} from "@t3tools/client-runtime/codex-cli-switch";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentScope } from "../../state/session";
import { CODEX_CLI_SWITCH } from "../settings/codexCliSwitchCopy";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const DISMISSALS_KEY = "t3code:codex-cli-notice-dismissals";
const NO_DISMISSALS: CodexCliNoticeDismissals = {};

/** Points a thread on a ChatGPT connection to its provider's page, where it can be switched. */
export function useCodexCliNotice({
  environmentId,
  provider,
  config,
  onOpenProviderSetup,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider | null;
  readonly config: Parameters<typeof showsCodexCliNotice>[0]["config"];
  readonly onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
}): ComposerBannerStackItem | null {
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [dismissals, setDismissals] = useLocalStorage(
    DISMISSALS_KEY,
    NO_DISMISSALS,
    CodexCliNoticeDismissals,
  );
  const [now] = useState(() => Date.now());
  if (
    provider === null ||
    !canManage ||
    !showsCodexCliNotice({ environmentId, provider, config, dismissals, now })
  ) {
    return null;
  }
  const { instanceId } = provider;
  return {
    id: `codex-cli-switch:${environmentId}:${instanceId}`,
    variant: "warning",
    icon: <AlertTriangleIcon />,
    title: m(CODEX_CLI_SWITCH.title),
    description: m(CODEX_CLI_SWITCH.body),
    actions: (
      <Button size="xs" variant="ghost" onClick={() => onOpenProviderSetup(instanceId)}>
        {m(CODEX_CLI_SWITCH.action)}
      </Button>
    ),
    dismissLabel: m(CODEX_CLI_SWITCH.dismiss),
    onDismiss: () =>
      setDismissals((current) =>
        hideCodexCliNotice(current, environmentId, instanceId, Date.now()),
      ),
  };
}
