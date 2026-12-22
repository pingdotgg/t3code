import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { type M, msg, T, useGT, Var, useMessages } from "gt-react";
import { useId, useRef, useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

function describeSshTarget(request: DesktopSshPasswordPromptRequest): string {
  return request.username ? `${request.username}@${request.destination}` : request.destination;
}

function formatRemainingSeconds(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function getPromptErrorMessage(error: unknown, m: M): string {
  const message = thrownErrorMessage(error, m) ?? m(msg("SSH verification prompt failed."));
  return message.includes("expired") || message.includes("no longer pending")
    ? m(msg("This SSH verification prompt expired. Try connecting again."))
    : message;
}

let promptQueue: readonly DesktopSshPasswordPromptRequest[] = [];
const promptQueueListeners = new Set<() => void>();

function setPromptQueue(next: readonly DesktopSshPasswordPromptRequest[]) {
  promptQueue = next;
  for (const listener of promptQueueListeners) listener();
}

/**
 * Queues the desktop's SSH password prompts for the life of the page, so a prompt
 * that arrives while no dialog is mounted still waits for one.
 */
export function startSshPasswordPromptQueue(): () => void {
  const bridge = window.desktopBridge;
  if (!bridge) return () => undefined;
  const stopPrompts = bridge.onSshPasswordPrompt((request) => {
    if (promptQueue.some((queued) => queued.requestId === request.requestId)) return;
    setPromptQueue([...promptQueue, request]);
  });
  const stopSettled = bridge.onSshPasswordPromptSettled(removeSshPasswordPrompt);
  return () => {
    stopPrompts();
    stopSettled();
  };
}

function subscribePromptQueue(listener: () => void): () => void {
  promptQueueListeners.add(listener);
  return () => {
    promptQueueListeners.delete(listener);
  };
}

const readPromptQueue = () => promptQueue;

function removeSshPasswordPrompt(requestId: string) {
  if (!promptQueue.some((request) => request.requestId === requestId)) return;
  setPromptQueue(promptQueue.filter((request) => request.requestId !== requestId));
}

export function SshPasswordPromptDialog() {
  const queue = useSyncExternalStore(subscribePromptQueue, readPromptQueue, readPromptQueue);
  const currentRequest = queue[0] ?? null;

  if (!currentRequest) {
    return null;
  }

  return <ActiveSshPasswordPrompt key={currentRequest.requestId} request={currentRequest} />;
}

function ActiveSshPasswordPrompt({
  request,
}: {
  readonly request: DesktopSshPasswordPromptRequest;
}) {
  const m = useMessages();
  const gt = useGT();
  const [password, setPassword] = useState("");
  const [isResponding, setIsResponding] = useState(false);
  const [responseError, setResponseError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const isRespondingRef = useRef(false);
  const formId = useId();
  const isNotice = request.kind === "notice";
  const isCacheable = request.cacheable !== false;

  const expiresAtMs = Date.parse(request.expiresAt);
  const now = useNowSecond();
  const isExpired = useDeadlinePassed(Number.isFinite(expiresAtMs) ? expiresAtMs : null);
  const remainingMs = Number.isFinite(expiresAtMs)
    ? isExpired
      ? 0
      : Math.max(0, expiresAtMs - now)
    : null;
  const remainingSeconds = remainingMs === null ? null : Math.ceil(remainingMs / 1_000);
  const remainingLabel =
    remainingSeconds === null ? null : formatRemainingSeconds(remainingSeconds);
  const visibleResponseError = isExpired
    ? gt`This SSH verification prompt expired. Try connecting again.`
    : responseError;

  const respond = async (nextPassword: string | null) => {
    if (isRespondingRef.current) {
      return;
    }

    const requestId = request.requestId;
    if (nextPassword !== null && isExpired) {
      setResponseError(gt`This SSH verification prompt expired. Try connecting again.`);
      return;
    }

    isRespondingRef.current = true;
    setIsResponding(true);
    setResponseError(null);
    const result = await settlePromise(async () =>
      window.desktopBridge?.resolveSshPasswordPrompt(requestId, nextPassword),
    );
    if (AsyncResult.isSuccess(result) || nextPassword === null) {
      removeSshPasswordPrompt(requestId);
    } else {
      setResponseError(getPromptErrorMessage(Cause.squash(result.cause), m));
    }
    isRespondingRef.current = false;
    setIsResponding(false);
  };

  const dismissExpiredPrompt = () => {
    removeSshPasswordPrompt(request.requestId);
  };

  const cancelPrompt = () => {
    if (isExpired) {
      dismissExpiredPrompt();
      return;
    }
    void respond(null);
  };

  const target = describeSshTarget(request);
  const countdown = remainingLabel ? (
    <span
      className={
        isExpired
          ? "shrink-0 text-xs font-medium text-destructive"
          : "shrink-0 text-xs tabular-nums text-muted-foreground"
      }
    >
      {isExpired ? gt`Expired` : remainingLabel}
    </span>
  ) : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancelPrompt();
        }
      }}
    >
      <DialogPopup
        className="max-w-md"
        initialFocus={isNotice ? cancelButtonRef : inputRef}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {isNotice ? <T>Touch your security key</T> : <T>SSH verification required</T>}
          </DialogTitle>
          <DialogDescription>
            {isNotice ? (
              <T>
                Touch or confirm on your hardware security key to continue connecting to{" "}
                <code>
                  <Var>{target}</Var>
                </code>
                . This dialog closes automatically once confirmed.
              </T>
            ) : isCacheable ? (
              <T>
                Enter the password or verification code required by{" "}
                <code>
                  <Var>{target}</Var>
                </code>
                . T3 Code passes your response to the local SSH process and keeps it in memory to
                reuse for this host. T3 Code does not write it to disk.
              </T>
            ) : (
              <T>
                Enter the PIN or verification code required by{" "}
                <code>
                  <Var>{target}</Var>
                </code>
                . T3 Code passes your response to the local SSH process once and does not keep it in
                memory or write it to disk.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          {isNotice ? (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3 rounded-lg border bg-muted/40 px-3 py-2.5">
                <p className="min-w-0 wrap-anywhere text-sm font-medium text-foreground">
                  {request.prompt}
                </p>
                {countdown}
              </div>
              {visibleResponseError ? (
                <p className="text-sm text-destructive">{visibleResponseError}</p>
              ) : (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner aria-hidden className="shrink-0" size="sm" tone="muted" />
                  <span>
                    <T>Waiting for hardware security key confirmation…</T>
                  </span>
                </div>
              )}
            </div>
          ) : (
            <form
              className="space-y-3"
              id={formId}
              onSubmit={(event) => {
                event.preventDefault();
                void respond(password);
              }}
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 wrap-anywhere text-sm font-medium text-foreground">
                    {request.prompt}
                  </p>
                  {countdown}
                </div>
                <Input
                  ref={inputRef}
                  autoComplete={isCacheable ? "current-password" : "off"}
                  disabled={isResponding || isExpired}
                  name="ssh-password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              {visibleResponseError ? (
                <p className="text-sm text-destructive">{visibleResponseError}</p>
              ) : isCacheable ? (
                <p className="text-sm text-muted-foreground">
                  <T>
                    SSH keys may replace a password, but your server can still require a
                    verification code.
                  </T>
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <T>
                    This response is used once for this prompt and is not cached for future
                    connections.
                  </T>
                </p>
              )}
            </form>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button
            ref={cancelButtonRef}
            disabled={isResponding}
            type="button"
            variant="outline"
            onClick={cancelPrompt}
          >
            {isExpired ? gt`Dismiss` : gt`Cancel`}
          </Button>
          {!isNotice ? (
            <Button disabled={isResponding || isExpired} form={formId} type="submit">
              <T>Continue</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
