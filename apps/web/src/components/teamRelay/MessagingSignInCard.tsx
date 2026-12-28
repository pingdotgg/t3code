import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MessagesSquareIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  type MessagingSignInPrompt,
  messagingSignInDismissal,
} from "./messagingSignInPrompt.logic";

/** Whether the prompt was dismissed this session; signing in forgets that, so an unbind asks again. */
export function useMessagingSignInDismissed(connected: boolean): boolean {
  const dismissed = useSyncExternalStore(
    messagingSignInDismissal.subscribe,
    messagingSignInDismissal.get,
    () => false,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the session dismissal in session storage once signed in, so a later unbind prompts again
  useEffect(() => {
    if (connected) messagingSignInDismissal.clear();
  }, [connected]);
  return dismissed;
}

/** The prompt's look; `signIn` is the one-click TruSphere sign-in for the `sign-in` case. */
export function MessagingSignInCard({
  prompt,
  variant,
  dismissible,
  dismissed,
  signIn,
  className,
  onNavigate,
}: {
  readonly prompt: MessagingSignInPrompt;
  /**
   * `card` for a sidebar, `panel` inside a page, `page` as a page's whole content, and `status`
   * for one quiet line beside a page that already shows the sign-in.
   */
  readonly variant: "card" | "panel" | "page" | "status";
  readonly dismissible: boolean;
  readonly dismissed: boolean;
  readonly signIn: ReactNode;
  readonly className?: string | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  if (prompt.kind === "hidden" || (dismissible && dismissed)) return null;

  if (variant === "status")
    return (
      <p className={cn("px-2 text-sidebar-muted-foreground text-xs", className)} role="status">
        {prompt.kind === "sign-in" ? (
          <T>Sign in to see your conversations.</T>
        ) : (
          <T>Ping isn't connected.</T>
        )}
      </p>
    );

  const card = variant === "card";
  const page = variant === "page";
  const settingsLink = (
    <div>
      <Button
        size="xs"
        variant="outline"
        render={<Link to="/settings/messaging" onClick={onNavigate} />}
      >
        <T>Open Settings → Messaging</T>
      </Button>
    </div>
  );

  return (
    <section
      aria-label={gt`Ping sign-in`}
      className={cn(
        "relative flex flex-col gap-2",
        card
          ? "mx-2 rounded-md border border-sidebar-border/60 p-3 text-sidebar-muted-foreground text-xs"
          : page
            ? "w-full max-w-sm items-center gap-3 text-center text-messaging-muted text-sm"
            : "w-full max-w-lg rounded-md border border-border bg-messaging-elevated p-4 text-left text-messaging-muted text-sm",
        className,
      )}
    >
      {page ? (
        <MessagesSquareIcon aria-hidden className="mb-1 size-10 text-messaging-muted" />
      ) : null}
      {dismissible ? (
        <div className="absolute top-1.5 right-1.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Hide until next time`}
            title={gt`Hide until next time`}
            onClick={messagingSignInDismissal.dismiss}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      <p
        className={cn(
          "font-medium text-foreground",
          dismissible && "pe-6",
          card ? "text-xs" : page ? "font-semibold text-xl" : "text-sm",
        )}
      >
        {prompt.kind === "sign-in" ? <T>Sign in to Ping</T> : <T>Ping isn't connected</T>}
      </p>
      {prompt.kind === "sign-in" ? (
        <>
          <p>
            <T>
              Message teammates and your org's team bots. TruSphere signs you in with your work
              Google account.
            </T>
          </p>
          {signIn}
        </>
      ) : prompt.kind === "no-trusphere" ? (
        <>
          <p>
            <T>This server has no TruSphere sign-in set up, so it can't sign you in to your org.</T>
          </p>
          {settingsLink}
        </>
      ) : (
        <>
          <p>
            <T>
              This server has no Ping address set up, which is normal for a dev or custom server.
              Add one to sign in to your org.
            </T>
          </p>
          {settingsLink}
        </>
      )}
    </section>
  );
}
