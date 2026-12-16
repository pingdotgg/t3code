import { useAtomValue } from "@effect/atom-react";
import {
  isPastedSecretName,
  pastedSecretReference,
  secretRequestFailureMessage,
  type PastedSecret,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

/** Older servers have no place to keep the key, and a guest cannot write one. */
export function useCanStorePastedSecrets(environmentId: EnvironmentId): boolean {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const permitted = useAtomValue(serverEnvironment.storePastedSecret.permissionAtom(environmentId));
  return permitted && config?.pastedSecretFiles === true;
}

/**
 * Offers to keep a pasted key out of the message. Closing without a choice inserts nothing:
 * the key is still on the clipboard, and nothing reaches the draft.
 */
export function PastedSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly secret: PastedSecret;
  /** Text for the composer in place of the paste, or null to insert nothing. */
  readonly onClose: (text: string | null) => void;
  readonly pastedText: string;
}) {
  const messages = useMessages();
  const nameId = useId();
  const errorId = useId();
  const [name, setName] = useState(props.secret.name);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const store = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store pasted secret",
    // The failure cause holds the key; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const trimmedName = name.trim();
  const nameValid = isPastedSecretName(trimmedName);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || !nameValid) return;
    setSubmitting(true);
    setError(null);
    const result = await store({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, value: props.secret.value },
    });
    setSubmitting(false);
    if (result._tag === "Success") {
      props.onClose(pastedSecretReference(trimmedName, result.value.file));
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), messages));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) props.onClose(null);
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form className="flex min-h-0 flex-col" autoComplete="off" onSubmit={onSubmit}>
          <DialogHeader>
            <DialogTitle>
              <T>Keep this API key out of chat?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                T3 Code saves it in a private file that this thread's agent can read for 24 hours.
                Your message gets a reference to the file instead of the key.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
              <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <code className="min-w-0 truncate font-mono text-sm text-foreground">
                {props.secret.masked}
              </code>
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <Label htmlFor={nameId}>
                <T>Name</T>
              </Label>
              <Input
                id={nameId}
                font="mono"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={name}
                disabled={submitting}
                aria-invalid={!nameValid || error !== null || undefined}
                aria-describedby={error !== null ? errorId : undefined}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError(null);
                }}
              />
            </div>
            {error !== null ? (
              <p id={errorId} role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {/* A plain button, so Enter on open stores rather than pastes. */}
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => props.onClose(props.pastedText)}
            >
              <T>Paste as is</T>
            </Button>
            <DialogAction type="submit" disabled={submitting || !nameValid}>
              <T>Save securely</T>
            </DialogAction>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
