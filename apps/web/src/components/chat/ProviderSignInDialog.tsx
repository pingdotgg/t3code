import { useAtomValue } from "@effect/atom-react";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg, mSource, T, useGT, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { CodexSetupSection } from "../settings/CodexSetupSection";
import { readCodexSetupMode } from "@t3tools/client-runtime/provider-instance-settings";
import { ProviderAuthenticationSection } from "../settings/ProviderAuthenticationSection";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const noop = () => undefined;

export interface ProviderSignInRequest {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerName?: string | undefined;
  readonly queuedPrompt: boolean;
}

export function providerSignInBannerItem(
  input: {
    readonly providerName: string;
    readonly onCancel: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "provider-sign-in-wait",
    group: "attention",
    variant: "info",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title: resolve(msg`Waiting for ${{ provider: input.providerName }} sign-in`),
    description: resolve(msg("Prompt queued, will send automatically once signed in.")),
    actions: (
      <Button size="xs" variant="ghost" onClick={input.onCancel}>
        {resolve(msg("Cancel"))}
      </Button>
    ),
  };
}

export function ProviderSignInDialog(props: {
  readonly request: ProviderSignInRequest | null;
  readonly onCancel: () => void;
  readonly onOpenSettings?:
    | ((environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void)
    | undefined;
}) {
  const { request, onCancel, onOpenSettings } = props;
  if (request === null) {
    return null;
  }

  return (
    <MountedProviderSignInDialog
      key={`${request.environmentId}:${request.instanceId}`}
      request={request}
      onCancel={onCancel}
      onOpenSettings={onOpenSettings}
    />
  );
}

function MountedProviderSignInDialog(props: {
  readonly request: ProviderSignInRequest;
  readonly onCancel: () => void;
  readonly onOpenSettings:
    | ((environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void)
    | undefined;
}) {
  const { request, onCancel, onOpenSettings } = props;
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(request.environmentId));
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(request.environmentId));
  const provider = providers?.find((candidate) => candidate.instanceId === request.instanceId);
  const codexSetupMode =
    provider?.driver === "codex"
      ? readCodexSetupMode(serverSettings?.providerInstances[request.instanceId]?.config)
      : null;
  const authQuery = useEnvironmentQuery(
    serverEnvironment.providerAuthState({
      environmentId: request.environmentId,
      input: { instanceId: request.instanceId },
    }),
    useMessages(),
  );
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, {
    reportFailure: false,
    reportDefect: false,
  });

  const providerName =
    provider?.displayName?.trim() ||
    (provider ? PROVIDER_DISPLAY_NAMES[provider.driver] : undefined) ||
    String(request.instanceId);

  const handleCancel = () => {
    const auth = authQuery.data;
    const isActiveFlow =
      auth?.flowId != null &&
      (auth.phase === "starting" || auth.phase === "waiting" || auth.phase === "verifying");
    if (isActiveFlow && auth.flowId) {
      void cancelAuth({
        environmentId: request.environmentId,
        input: { instanceId: request.instanceId, flowId: auth.flowId },
      });
    }
    onCancel();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          handleCancel();
        }
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ provider: providerName }}`}</DialogTitle>
          <DialogDescription>
            {request.queuedPrompt
              ? gt`Your prompt is queued and will send automatically once you finish signing in on ${{ environment: request.environmentLabel }}.`
              : gt`Finish signing in on ${{ environment: request.environmentLabel }} to use ${{ provider: providerName }}.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {provider?.driver === "codex" && codexSetupMode === "managed" ? (
            <CodexSetupSection
              environmentId={request.environmentId}
              instanceId={request.instanceId}
              provider={provider}
              mode="managed"
              enabled={provider.enabled}
              readOnly={false}
              autoStart
              onAutoStartConsumed={noop}
              onModeChange={noop}
            />
          ) : provider ? (
            <ProviderAuthenticationSection
              key={`${request.environmentId}:${request.instanceId}`}
              environmentId={request.environmentId}
              environmentLabel={request.environmentLabel}
              instanceId={request.instanceId}
              provider={provider}
              readOnly={false}
              autoStart
              autoOpenBrowser
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              <T>Loading provider details…</T>
            </p>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {onOpenSettings ? (
            <Button
              size="sm"
              variant="ghost-muted"
              onClick={() => {
                const { environmentId, instanceId } = request;
                handleCancel();
                onOpenSettings(environmentId, instanceId);
              }}
            >
              <T>Open provider settings</T>
            </Button>
          ) : null}
          <Button size="sm" variant="outline" onClick={handleCancel}>
            <T>Cancel</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
