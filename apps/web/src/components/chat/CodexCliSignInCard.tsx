import { useAtomValue } from "@effect/atom-react";
import { codexCliSwitchStep } from "@t3tools/client-runtime/codex-cli-switch";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isWebUrl } from "@t3tools/shared/url";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { OpenAI } from "../Icons";
import { readProviderAuthCallbackMode } from "../settings/providerSignInRouting";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkLogRow } from "./WorkLog";

export function CodexCliSignInCard({
  environmentId,
  threadId,
  instanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const m = useMessages();
  const target = { instanceId, switchTo: "codexCli" } as const;
  const allowed = useAtomValue(serverEnvironment.startProviderAuth.permissionAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const offered = codexCliSwitchStep(instanceId, settings, null, m);
  const canSwitch = allowed && offered !== null && offered.type !== "done";
  const auth = useEnvironmentQuery(
    canSwitch ? serverEnvironment.providerAuthState({ environmentId, input: target }) : null,
    m,
  ).data;
  const start = useAtomCommand(serverEnvironment.startProviderAuth, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const step = codexCliSwitchStep(instanceId, settings, auth, m);

  if (!canSwitch || step === null || step.type === "done") {
    const done = step?.type === "done";
    return (
      <WorkLogRow
        data-v2-item-type="system_notice"
        icon={<OpenAI aria-hidden className="size-3.5" />}
        label={
          <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
            <span className="truncate">
              {done
                ? gt`Signed in to Codex CLI`
                : gt`Your ChatGPT connection can't play audio, but Codex CLI can.`}
            </span>
            {done ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            ) : null}
          </span>
        }
      />
    );
  }

  const signIn = async () => {
    setError(null);
    const result = await start({
      environmentId,
      input: {
        ...target,
        retryThreadId: threadId,
        callbackMode: readProviderAuthCallbackMode(environmentId),
      },
    });
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
  };
  const openPage = async (url: string) => {
    setError(null);
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch {
      setError(gt`Could not open the sign-in page.`);
    }
  };
  const shownError = error ?? (step.type === "offer" ? step.error : null);
  const flowId = step.type === "offer" ? null : step.flowId;

  return (
    <div
      data-v2-item-type="system_notice"
      className="my-2 flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background">
          <OpenAI aria-hidden className="size-5" />
        </span>
        <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
          {step.type === "offer" ? <T>Let GPT hear this clip</T> : <T>Signing in to Codex CLI</T>}
        </p>
        {step.type === "offer" ? (
          <Button type="button" size="xs" className="shrink-0" onClick={() => void signIn()}>
            <T>Sign in to Codex CLI</T>
          </Button>
        ) : null}
      </div>
      {step.type === "offer" ? (
        <p className="text-sm text-muted-foreground">
          <T>
            Your ChatGPT connection can't play audio, but Codex CLI can. It uses the same ChatGPT
            plan, and this chat stays here.
          </T>
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-2 text-sm text-muted-foreground" aria-live="polite">
            {step.type === "browser" ? (
              <p className="flex items-center gap-2">
                <CheckIcon aria-hidden className="size-4 shrink-0 text-success-foreground" />
                <T>Codex CLI installed</T>
              </p>
            ) : null}
            <p className="flex items-center gap-2">
              <Spinner aria-hidden className="size-4 shrink-0" />
              {step.type === "browser" ? (
                <T>Waiting for you to sign in in your browser</T>
              ) : (
                step.label
              )}
            </p>
            {step.type === "browser" && step.userCode !== null ? (
              <p>
                <T>
                  Enter code{" "}
                  <code className="select-all font-mono text-foreground">
                    <Var>{step.userCode}</Var>
                  </code>{" "}
                  in your browser.
                </T>
              </p>
            ) : null}
          </div>
          {flowId !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              {step.type === "browser" ? (
                <Button type="button" size="xs" onClick={() => void openPage(step.url)}>
                  <T>Open sign-in page</T>
                  <ExternalLinkIcon />
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void cancel({ environmentId, input: { ...target, flowId } })}
              >
                <T>Cancel</T>
              </Button>
            </div>
          ) : null}
          {flowId !== null ? (
            <p className="text-xs text-muted-foreground">
              <T>If you cancel, your current connection keeps working.</T>
            </p>
          ) : null}
        </>
      )}
      {shownError !== null ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {shownError}
        </p>
      ) : null}
    </div>
  );
}
