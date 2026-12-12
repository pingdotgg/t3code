import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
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
import { toastManager } from "../ui/toast";

/** A step's outcome: the page to approve on (null: already signed in), or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

export type McpSignInState =
  | { readonly phase: "starting" }
  | { readonly phase: "ready" | "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

/**
 * The paste-back sign-in for an MCP server: the user approves in a browser, then pastes the
 * address it lands on, which is often a localhost page on another machine. Callers decide who
 * signs in, the agent or T3.
 */
export function useMcpSignInDialog(options: {
  readonly server: string;
  readonly start: () => Promise<McpSignInStep<string | null>>;
  readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
}) {
  const { server } = options;
  const gt = useGT();
  const [signIn, setSignIn] = useState<McpSignInState | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
  };
  const done = () => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async () => {
    const current = ++attempt.current;
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await options.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value === null) {
      done();
    } else {
      setSignIn({ phase: "ready", url: result.value });
    }
  };
  const finish = async (url: string) => {
    if (callbackUrl.trim().length === 0) return;
    const current = attempt.current;
    setSignIn({ phase: "finishing", url });
    const result = await options.complete(callbackUrl.trim());
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, message: result.message });
    } else {
      done();
    }
  };

  const dialog = (
    <McpSignInDialog
      server={server}
      signIn={signIn}
      open={signIn !== null}
      callbackUrl={callbackUrl}
      onCallbackUrlChange={setCallbackUrl}
      onFinish={(url) => void finish(url)}
      onRetry={() => void begin()}
      onClose={close}
    />
  );

  return { begin, dialog };
}

/** The dialog alone, for callers that keep the sign-in's state themselves. */
export function McpSignInDialog({
  server,
  signIn,
  open,
  callbackUrl,
  onCallbackUrlChange,
  onFinish,
  onRetry,
  onClose,
  finalFocus,
}: {
  readonly server: string;
  readonly signIn: McpSignInState | null;
  readonly open: boolean;
  readonly callbackUrl: string;
  readonly onCallbackUrlChange: (callbackUrl: string) => void;
  readonly onFinish: (url: string) => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  /** Where focus goes when the dialog closes, when its trigger may be gone. */
  readonly finalFocus?: () => HTMLElement | null;
}) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg" {...(finalFocus ? { finalFocus } : {})}>
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Approve access in your browser. It then opens a page that may not load: copy that
              page's address and paste it here.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (callbackUrl.trim().length > 0) onFinish(url);
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>Address of the page your browser opened</T>
                <Input
                  // Browsers can hide `http://`, which the environment adds back.
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  maxLength={16_384}
                  disabled={signIn?.phase === "finishing"}
                  onChange={(event) => onCallbackUrlChange(event.target.value)}
                />
              </label>
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {url === null && signIn?.phase === "failed" ? (
            <Button onClick={onRetry}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={
                url === null || signIn?.phase === "finishing" || callbackUrl.trim().length === 0
              }
            >
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
