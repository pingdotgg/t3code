import { secondTick } from "@t3tools/client-runtime/clock";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { describeSignInCardWindow } from "@t3tools/client-runtime/state/bot-platform";
import type { BotSignInCard as BotSignInCardValue, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CheckCircle2Icon, KeyRoundIcon, TriangleAlertIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { readLocalApi } from "~/localApi";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

const never = () => () => {};
const noTick = () => 0;

const formatRemaining = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export interface BotSignInCardActions {
  readonly onSignIn: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onFinish: (callbackUrl: string) => void;
}

/** The card as the user sees it; `BotSignInCard` wires it to the environment. */
export function BotSignInCardView({
  card,
  nowMs,
  busy,
  actions,
  signInUrl = null,
  surface = "default",
}: {
  readonly card: BotSignInCardValue;
  readonly nowMs: number;
  readonly busy: boolean;
  readonly actions: BotSignInCardActions;
  /** The page Sign in opened, linked in the card in case a popup blocker stopped it. */
  readonly signInUrl?: string | null;
  /** `glass` when the card floats over the chat timeline. */
  readonly surface?: "default" | "glass";
}) {
  const gt = useGT();
  const [callbackUrl, setCallbackUrl] = useState("");
  const signInWindow = describeSignInCardWindow(card, nowMs);
  const service = card.serviceName;

  if (card.state === "connected") {
    return (
      <Alert
        variant="success"
        surface={surface}
        data-slot="bot-sign-in-card"
        data-state="connected"
      >
        <CheckCircle2Icon />
        <AlertTitle>
          <T>
            Connected to <Var>{service}</Var>
          </T>
        </AlertTitle>
        <AlertDescription>
          <T>Your bots can use this service now.</T>
        </AlertDescription>
      </Alert>
    );
  }

  if (!signInWindow.actionable) {
    const title =
      card.state === "failed"
        ? gt("Sign-in to {service} failed", { service })
        : card.state === "cancelled"
          ? gt("Sign-in to {service} was cancelled", { service })
          : gt("Sign-in to {service} expired", { service });
    return (
      <Alert
        variant={card.state === "failed" ? "error" : "warning"}
        surface={surface}
        data-slot="bot-sign-in-card"
        data-state={signInWindow.expired && card.state === "waiting" ? "expired" : card.state}
      >
        <TriangleAlertIcon />
        <AlertTitle>{title}</AlertTitle>
        {card.error ? <AlertDescription>{card.error}</AlertDescription> : null}
        <AlertAction>
          <Button size="xs" variant="outline" disabled={busy} onClick={actions.onRetry}>
            <T>Try again</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  return (
    <Alert variant="info" surface={surface} data-slot="bot-sign-in-card" data-state="waiting">
      <KeyRoundIcon />
      <AlertTitle>
        <T>
          Sign in to <Var>{service}</Var>
        </T>
      </AlertTitle>
      <AlertDescription>
        <span>
          {card.providerDomain
            ? gt("Opens {domain}. Expires in {time}.", {
                domain: card.providerDomain,
                time: formatRemaining(signInWindow.remainingSeconds),
              })
            : gt("Expires in {time}.", { time: formatRemaining(signInWindow.remainingSeconds) })}
        </span>
        {signInUrl ? (
          <a
            href={signInUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-foreground underline underline-offset-2"
          >
            <T>Open sign-in page</T>
          </a>
        ) : null}
        <Collapsible>
          <CollapsibleTrigger render={<Button size="xs" variant="ghost-muted" />}>
            <T>Paste callback URL instead</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <form
              className="flex gap-2 pt-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (callbackUrl.trim().length > 0) actions.onFinish(callbackUrl.trim());
              }}
            >
              <Input
                size="sm"
                aria-label={gt("Callback URL")}
                placeholder="http://localhost/callback?code=…"
                value={callbackUrl}
                onChange={(event) => setCallbackUrl(event.target.value)}
              />
              <Button
                size="xs"
                type="submit"
                variant="outline"
                disabled={busy || callbackUrl.trim().length === 0}
              >
                <T>Finish</T>
              </Button>
            </form>
          </CollapsiblePanel>
        </Collapsible>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="ghost" disabled={busy} onClick={actions.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={busy} onClick={actions.onSignIn}>
          <T>Sign in</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}

export function BotSignInCard({
  environmentId,
  card,
  onCardChange,
  surface = "default",
}: {
  readonly environmentId: EnvironmentId;
  readonly card: BotSignInCardValue;
  readonly onCardChange: (card: BotSignInCardValue) => void;
  readonly surface?: "default" | "glass";
}) {
  const gt = useGT();
  const live = card.state === "waiting";
  const nowMs = useSyncExternalStore(
    live ? secondTick.subscribe : never,
    live ? secondTick.getSnapshot : noTick,
    live ? secondTick.getSnapshot : noTick,
  );
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<{
    readonly cardId: string;
    readonly state: BotSignInCardValue["state"];
    readonly url: string;
  } | null>(null);
  const signInUrl =
    opened !== null && opened.cardId === card.id && opened.state === card.state ? opened.url : null;
  const open = useAtomCommand(botPlatformEnvironment.signInOpen);
  const finish = useAtomCommand(botPlatformEnvironment.signInFinish);
  const cancel = useAtomCommand(botPlatformEnvironment.signInCancel);
  const restart = useAtomCommand(botPlatformEnvironment.signInRestart);
  const target = { environmentId, input: { cardId: card.id } };

  const settleCard = async (
    run: () => Promise<AtomCommandResult<{ readonly card: BotSignInCardValue }, unknown>>,
  ) => {
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result._tag === "Success") onCardChange(result.value.card);
  };

  const actions: BotSignInCardActions = {
    onSignIn: async () => {
      setBusy(true);
      const result = await open(target);
      setBusy(false);
      if (result._tag !== "Success") return;
      // A browser may block a popup opened after an await without saying so; keep a link too.
      setOpened({ cardId: card.id, state: card.state, url: result.value.url });
      await readLocalApi()
        ?.shell.openExternal(result.value.url)
        .catch(() =>
          toastManager.add({ type: "error", title: gt("Could not open the sign-in page") }),
        );
    },
    onCancel: () => void settleCard(() => cancel(target)),
    onRetry: () => void settleCard(() => restart(target)),
    onFinish: (callbackUrl) =>
      void settleCard(() => finish({ environmentId, input: { cardId: card.id, callbackUrl } })),
  };

  return (
    <BotSignInCardView
      card={card}
      nowMs={nowMs}
      busy={busy}
      actions={actions}
      signInUrl={signInUrl}
      surface={surface}
    />
  );
}
