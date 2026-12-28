import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { fullAccessOfferShown } from "./botEditor.logic";

/**
 * The one-time offer to give a bot made before full access was the default full access. Either
 * answer is stored with the bot on the server, so the offer never comes back for it.
 */
export function BotFullAccessOffer({
  environmentId,
  bot,
  canOperate,
  onAnswered,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
  /** Called with the saved bot after the owner answers. */
  readonly onAnswered?: (bot: Bot) => void;
  /** For the wrapper, rendered only while the offer shows. */
  readonly className?: string;
}) {
  const gt = useGT();
  const answer = useAtomCommand(botsEnvironment.answerFullAccessOffer, {
    label: "answer bot full access offer",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  // Hides the offer as soon as it is answered, before the refreshed bot arrives.
  const [answered, setAnswered] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (answered || !fullAccessOfferShown(bot, canOperate)) return null;

  const decide = async (accept: boolean) => {
    setBusy(true);
    setFailure(null);
    const result = await answer({ environmentId, input: { id: bot.id, accept } });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    setAnswered(true);
    onAnswered?.(result.value.bot);
  };

  return (
    <div className={className}>
      <section
        className="rounded-lg border border-border bg-card p-3 text-sm"
        aria-label={gt`Full access offer`}
      >
        <div className="flex items-start gap-2">
          <KeyRoundIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              <T>Give this bot full access?</T>
            </p>
            <p className="mt-0.5 text-pretty text-muted-foreground">
              {bot.kind === "personal" ? (
                <T>
                  This bot was made before bots got full access by default, so it keeps its own list
                  of tools. Full access gives it every tool a normal thread has, including the
                  shell, T3 Code's tools and your MCP gateway, in conversations you start and your
                  routines. Anyone else still gets its limited tools. You can narrow it again in its
                  settings.
                </T>
              ) : (
                <T>
                  This bot was made before bots got full access by default, so it keeps its own list
                  of tools. Full access gives it every tool a normal thread has, including the shell
                  and T3 Code's tools, in conversations you start. Anyone else still gets its
                  limited tools. You can narrow it again in its settings.
                </T>
              )}
            </p>
            {failure === null ? null : (
              <p className="mt-1 text-destructive text-xs" role="alert">
                {failure}
              </p>
            )}
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => void decide(true)}>
                <T>Give full access</T>
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide(false)}>
                <T>Keep its tools</T>
              </Button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
