import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { PlugIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ownerGatewayOfferShown } from "./botEditor.logic";

/**
 * The one-time offer to give a bot made before the MCP gateway setting its owner's gateway. Either
 * answer is stored with the bot on the server, so the offer never comes back for it.
 */
export function BotOwnerGatewayOffer({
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
  const answer = useAtomCommand(botsEnvironment.answerOwnerGatewayOffer, {
    label: "answer bot MCP gateway offer",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  // Hides the offer as soon as it is answered, before the refreshed bot arrives.
  const [answered, setAnswered] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (answered || !ownerGatewayOfferShown(bot, canOperate)) return null;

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
        aria-label={gt`MCP gateway offer`}
      >
        <div className="flex items-start gap-2">
          <PlugIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              <T>Use your MCP gateway?</T>
            </p>
            <p className="mt-0.5 text-pretty text-muted-foreground">
              <T>
                This bot was made before bots could use your MCP gateway, so it only has the servers
                in its own settings. Turn it on to give it your servers from Settings → MCP servers,
                in conversations you start and your routines.
              </T>
            </p>
            {failure === null ? null : (
              <p className="mt-1 text-destructive text-xs" role="alert">
                {failure}
              </p>
            )}
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => void decide(true)}>
                <T>Turn on</T>
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide(false)}>
                <T>No thanks</T>
              </Button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
