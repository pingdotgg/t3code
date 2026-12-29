import { chatGptSwitchBack, codexCliSwitch } from "@t3tools/client-runtime/codex-cli-switch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useManagedPolicy } from "../../state/managedPolicy";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  CHATGPT_SWITCH_BACK,
  chatGptSwitchBackPrompt,
  CODEX_CLI_SWITCH,
  codexCliSwitchPrompt,
} from "./codexCliSwitchCopy";
import { SettingsRow } from "./settingsLayout";

/** What a provider's page says about moving it between its ChatGPT connection and the Codex CLI. */
export function useCodexCliSwitch({
  environmentId,
  environmentLabel,
  instanceId,
  instance,
  name,
  provider,
  readOnly,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly name: string;
  readonly provider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}): { readonly notice: ReactNode; readonly switchBack: ReactNode } {
  const m = useMessages();
  const policy = useManagedPolicy(environmentId);
  const [saving, setSaving] = useState(false);
  const input = { instanceId, instance, provider, policy };
  const offer = codexCliSwitch(input);
  const back = chatGptSwitchBack(input);

  const save = async (next: ProviderInstanceConfig, prompt: string) => {
    if (!(await ensureLocalApi().dialogs.confirm(prompt))) return;
    setSaving(true);
    await onUpdate(next);
    setSaving(false);
  };

  return {
    notice:
      offer === null ? null : (
        <Alert variant="warning" role="note">
          <AlertTriangleIcon />
          <AlertTitle>
            <span className="text-foreground">{m(CODEX_CLI_SWITCH.title)}</span>
          </AlertTitle>
          <AlertDescription>
            <p className="text-muted-foreground">{m(CODEX_CLI_SWITCH.body)}</p>
            {offer.kind === "updateServer" ? (
              <p className="text-muted-foreground">{m(CODEX_CLI_SWITCH.updateServer)}</p>
            ) : null}
          </AlertDescription>
          {offer.kind === "ready" ? (
            <AlertAction>
              <Button
                size="xs"
                disabled={readOnly || saving}
                onClick={() =>
                  void save(
                    offer.next,
                    codexCliSwitchPrompt(
                      {
                        name,
                        environment: environmentLabel,
                        email: provider?.auth.email?.trim(),
                      },
                      m,
                    ),
                  )
                }
              >
                {m(CODEX_CLI_SWITCH.action)}
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ),
    switchBack:
      back === null ? null : (
        <SettingsRow
          title={m(CHATGPT_SWITCH_BACK.title)}
          description={m(CHATGPT_SWITCH_BACK.reason)}
          control={
            <Button
              size="sm"
              variant="ghost"
              disabled={readOnly || saving}
              onClick={() => void save(back, chatGptSwitchBackPrompt(name, m))}
            >
              {m(CHATGPT_SWITCH_BACK.action)}
            </Button>
          }
        />
      ),
  };
}
