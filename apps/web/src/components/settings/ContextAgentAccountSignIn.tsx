import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  ContextAgentSubscription,
  EnvironmentId,
  ProviderAuthState,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { CopyIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { isWebUrl } from "../../browser/webUrl";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { toastCommandFailure } from "./contextAgentSettingsControls";

export type Subscription = ContextAgentSubscription["provider"];

/**
 * The provider's sign-in as the accounts section runs it: one at a time for the instance, started
 * from a subscription's group with that subscription as its method.
 */
export interface AccountSignIn {
  readonly auth: ProviderAuthState | null;
  /** A sign-in is under way, wherever it was started. */
  readonly active: boolean;
  /** A command is on its way, or the sign-in is not read yet, so none can be sent. */
  readonly busy: boolean;
  /** The group this page last started a sign-in from; null before one and after a reload. */
  readonly startedBy: Subscription | null;
  readonly start: (provider: Subscription) => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly complete: (callbackUrl: string) => Promise<boolean>;
}

export function useAccountSignIn(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}): AccountSignIn {
  const gt = useGT();
  const target = { environmentId: props.environmentId, input: { instanceId: props.instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target)).data;
  const commands = { reportFailure: false, reportDefect: false };
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const completeAuth = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const [startedBy, setStartedBy] = useState<Subscription | null>(null);
  const [pending, setPending] = useState(false);
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const flowId = active ? auth.flowId : null;

  const send = async (
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    failureTitle: string,
  ) => {
    setPending(true);
    const result = await command();
    setPending(false);
    toastCommandFailure(result, failureTitle);
    return result._tag === "Success";
  };

  return {
    auth,
    active,
    busy: pending || auth === null,
    startedBy,
    start: async (provider) => {
      setStartedBy(provider);
      await send(
        () =>
          startAuth({
            environmentId: props.environmentId,
            input: { instanceId: props.instanceId, methodId: provider },
          }),
        gt("Could not start the sign-in"),
      );
    },
    cancel: async () => {
      if (flowId === null) return;
      await send(
        () =>
          cancelAuth({
            environmentId: props.environmentId,
            input: { instanceId: props.instanceId, flowId },
          }),
        gt("Could not cancel the sign-in"),
      );
    },
    complete: (callbackUrl) =>
      flowId === null
        ? Promise.resolve(false)
        : send(
            () =>
              completeAuth({
                environmentId: props.environmentId,
                input: { instanceId: props.instanceId, flowId, callbackUrl },
              }),
            gt("Could not finish the sign-in"),
          ),
  };
}

/**
 * Where the sign-in under a group stands: the browser page to finish it in, the callback address
 * to paste when that page does not load, and a failure this page's last sign-in ended with.
 */
export function SignInProgress(props: {
  readonly signIn: AccountSignIn;
  readonly provider: Subscription;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { signIn } = props;
  const [callback, setCallback] = useState("");
  const callbackId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    onError: () =>
      toastManager.add({
        type: "error",
        title: gt("Could not copy the sign-in link."),
        description: gt("Open the browser from here instead."),
      }),
  });
  const { auth } = signIn;
  if (auth === null) return null;
  if (!signIn.active)
    return auth.phase === "failed" && signIn.startedBy === props.provider ? (
      <p role="alert" className="pb-2 text-xs text-destructive [overflow-wrap:anywhere]">
        {auth.message ?? gt("The sign-in failed. Try again.")}
      </p>
    ) : null;

  const { interaction } = auth;
  const url = interaction?.type === "browser" ? interaction.url : auth.authorizationUrl;
  const acceptsCallback =
    url !== null && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const disabled = props.disabled || signIn.busy;
  const openBrowser = async () => {
    if (url === null) return;
    if (!isWebUrl(url)) {
      toastManager.add({
        type: "error",
        title: gt("This sign-in link is not a web address, so it was not opened."),
      });
      return;
    }
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not open the sign-in page. Copy the link and open it in your browser."),
      });
    }
  };
  const status =
    auth.phase === "starting"
      ? gt("Starting sign-in…")
      : auth.phase === "verifying"
        ? gt("Checking your account…")
        : url === null
          ? gt("A sign-in is under way.")
          : gt("Finish signing in in your browser.");

  return (
    <div className="grid gap-2 pb-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className="flex items-center gap-2 text-muted-foreground">
          {auth.phase === "waiting" ? null : <Spinner size="sm" />}
          {status}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          {auth.phase === "waiting" && url !== null ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => void openBrowser()}
              >
                <T>Open browser</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => copyToClipboard(url, undefined)}
              >
                <CopyIcon />
                {isCopied ? gt("Copied") : gt("Copy sign-in link")}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={disabled || auth.flowId === null}
            onClick={() => void signIn.cancel()}
          >
            <T>Cancel</T>
          </Button>
        </div>
      </div>
      {auth.phase === "waiting" && acceptsCallback ? (
        <form
          className="grid gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            const typed = callback.trim();
            if (typed === "") return;
            void signIn.complete(typed).then((sent) => {
              if (sent) setCallback("");
            });
          }}
        >
          <label htmlFor={callbackId} className="text-muted-foreground">
            <T>If the final localhost page does not load, paste its full URL here.</T>
          </label>
          <div className="flex items-center gap-1">
            <Input
              id={callbackId}
              size="sm"
              type="url"
              autoComplete="off"
              value={callback}
              disabled={disabled}
              maxLength={16_384}
              onValueChange={setCallback}
            />
            <Button type="submit" size="xs" disabled={disabled || callback.trim() === ""}>
              <T>Continue</T>
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
