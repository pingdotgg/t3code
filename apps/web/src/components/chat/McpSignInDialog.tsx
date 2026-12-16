import { parseMcpLoopbackAuthorizationRequest } from "@t3tools/shared/oauthCallback";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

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

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "ready" | "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

/**
 * Signs in to an MCP server: on desktop, catches the loopback callback locally so the browser
 * finishes sign-in automatically; elsewhere (or if the port is unavailable), falls back to pasting
 * the callback address. Callers decide who signs in, the agent or T3.
 */
export function useMcpSignInDialog(
  options: {
    readonly server: string;
    readonly start: () => Promise<McpSignInStep<string | null>>;
    readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  } | null,
) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [listening, setListening] = useState(false);
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  const finishing = useRef(false);
  const listeningUrl = useRef<string | null>(null);
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<typeof options>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the desktop loopback listener if the dialog unmounts mid-sign-in
  useEffect(
    () => () => {
      // A start() still in flight must not open a listener after unmount.
      attempt.current += 1;
      finishing.current = false;
      const url = listeningUrl.current;
      if (url === null) return;
      listeningUrl.current = null;
      void window.desktopBridge?.cancelMcpAuthCallback?.(url).catch(() => undefined);
    },
    [],
  );

  const stopListening = () => {
    const url = listeningUrl.current;
    if (url === null) return;
    listeningUrl.current = null;
    setListening(false);
    void window.desktopBridge?.cancelMcpAuthCallback?.(url).catch(() => undefined);
  };

  const close = () => {
    attempt.current += 1;
    finishing.current = false;
    stopListening();
    setSignIn(null);
    setActive(null);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const completeAttempt = async (
    flow: NonNullable<typeof options>,
    url: string,
    receivedCallbackUrl: string,
    automatic: boolean,
  ) => {
    if (finishing.current) return;
    finishing.current = true;
    const completion = ++attempt.current;
    stopListening();
    setSignIn({ phase: "finishing", url });
    let result: McpSignInStep<unknown>;
    try {
      result = await flow.complete(receivedCallbackUrl);
    } catch (error) {
      if (completion === attempt.current) finishing.current = false;
      throw error;
    }
    if (completion !== attempt.current) return;
    finishing.current = false;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: automatic ? null : url, message: result.message });
    } else {
      done(flow.server);
    }
  };
  const begin = async () => {
    const flow = active ?? options;
    if (!flow) return;
    finishing.current = false;
    stopListening();
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value === null) {
      done(flow.server);
    } else {
      const authorizationUrl = result.value;
      setSignIn({ phase: "ready", url: authorizationUrl });
      const receive = window.desktopBridge?.receiveMcpAuthCallback;
      if (receive && parseMcpLoopbackAuthorizationRequest(authorizationUrl) !== undefined) {
        listeningUrl.current = authorizationUrl;
        setListening(true);
        void receive(authorizationUrl)
          .then((outcome) => {
            if (current !== attempt.current || listeningUrl.current !== authorizationUrl) return;
            listeningUrl.current = null;
            setListening(false);
            if (outcome.status === "received") {
              void completeAttempt(flow, authorizationUrl, outcome.callbackUrl, true);
            }
          })
          .catch(() => {
            if (current !== attempt.current || listeningUrl.current !== authorizationUrl) return;
            listeningUrl.current = null;
            setListening(false);
          });
      }
    }
  };
  const finish = async (url: string) => {
    if (
      !active ||
      finishing.current ||
      signIn?.phase === "finishing" ||
      callbackUrl.trim().length === 0
    ) {
      return;
    }
    await completeAttempt(active, url, callbackUrl.trim(), false);
  };
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription>
            {listening ? (
              <T>
                Approve access in your browser. T3 Code will finish signing in automatically, or you
                can paste the page's address below.
              </T>
            ) : (
              <T>
                Approve access in your browser. It then opens a page that may not load: copy that
                page's address and paste it here.
              </T>
            )}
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
                void finish(url);
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={signIn?.phase === "finishing"}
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
              {signIn?.phase === "finishing" ? (
                <p className="text-sm text-muted-foreground">
                  <T>Finishing sign-in…</T>
                </p>
              ) : null}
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
                  onChange={(event) => setCallbackUrl(event.target.value)}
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
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {url === null && signIn?.phase === "failed" ? (
            <Button onClick={() => void begin()}>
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

  return { begin, dialog };
}
