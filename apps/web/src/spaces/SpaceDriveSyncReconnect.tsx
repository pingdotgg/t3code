import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import { spaceDriveErrorMessage } from "@t2code/client-runtime/state/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceDriveAccountId, SpaceDriveAttemptId, SpaceId } from "@t2code/contracts/spaces";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";

import { ensureLocalApi } from "~/localApi";
import { spacesEnvironment } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";

export function SpaceDriveSyncReconnect({
  environmentId,
  spaceId,
  accountId,
  accountLabel,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
  readonly accountId: SpaceDriveAccountId;
  /** Unknown once the account is disconnected. */
  readonly accountLabel: string | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const signIn = useAtomCommand(spacesEnvironment.drive.importFiles, { reportFailure: false });
  const submit = useAtomCommand(spacesEnvironment.drive.submitCallback, { reportFailure: false });
  const [attempt, setAttempt] = useState<{
    readonly id: SpaceDriveAttemptId;
    readonly url: string;
  } | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const controller = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Closing or leaving the page cancels the sign-in stream on the server.
  useEffect(() => () => controller.current?.abort(), []);

  const begin = async () => {
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setError(null);
    setAttempt(null);
    const result = await signIn(
      {
        environmentId,
        input: {
          environmentId,
          spaceId,
          keepInSync: true,
          reconnectAccountId: accountId,
          onEvent: (event) => {
            if (event.type === "authorization")
              setAttempt({ id: event.attemptId, url: event.authorizationUrl });
          },
        },
      },
      { signal: abort.signal },
    );
    if (abort.signal.aborted) return;
    setRunning(false);
    if (result._tag === "Success") onClose();
    else if (!isAtomCommandInterrupted(result))
      setError(spaceDriveErrorMessage(squashAtomCommandFailure(result), m));
  };
  const finish = async (attemptId: SpaceDriveAttemptId) => {
    setError(null);
    const result = await submit({
      environmentId,
      input: { environmentId, attemptId, callbackUrl: callbackUrl.trim() },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(spaceDriveErrorMessage(squashAtomCommandFailure(result), m));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Reconnect Google Drive</T>
          </DialogTitle>
          <DialogDescription>
            {accountLabel === undefined ? (
              <T>
                Sign in to the same Google account again. If the page your browser opens does not
                load, copy its address and paste it here.
              </T>
            ) : (
              <T>
                Sign in to <Var>{accountLabel}</Var> again. If the page your browser opens does not
                load, copy its address and paste it here.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {attempt && running ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void finish(attempt.id);
              }}
            >
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void ensureLocalApi()
                      .shell.openExternal(attempt.url)
                      .catch(() => setError(gt`Couldn't open Google. Allow pop-ups and try again.`))
                  }
                >
                  <T>Open sign-in page</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>Address of the page your browser opened</T>
                <Input
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={16_384}
                  value={callbackUrl}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
            </form>
          ) : running ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            {gt`Cancel`}
          </Button>
          {running ? (
            <Button type="submit" form={formId} disabled={!attempt || callbackUrl.trim() === ""}>
              <T>Finish sign-in</T>
            </Button>
          ) : (
            <Button onClick={() => void begin()}>
              <T>Sign in with Google</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
