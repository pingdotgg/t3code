import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { configureTruHubDraft, configureTruHubOfferShown, type BotDraft } from "./botEditor.logic";

/**
 * The one-time offer to let a bot made before the setting change The Hub for its owner. Either
 * answer is stored with the bot on the server, so the offer never comes back for it.
 */
export function BotConfigureTruHubOffer({
  environmentId,
  bot,
  canOperate,
  onAnswered,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
  readonly onAnswered?: (bot: Bot) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const answer = useAtomCommand(botsEnvironment.answerConfigureTruHubOffer, {
    label: "answer bot configure The Hub offer",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (answered || !configureTruHubOfferShown(bot, canOperate)) return null;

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
        aria-label={gt`Change The Hub offer`}
      >
        <div className="flex items-start gap-2">
          <SlidersHorizontalIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              <T>Let this bot set up The Hub for you?</T>
            </p>
            <p className="mt-0.5 text-pretty text-muted-foreground">
              <T>
                When you ask it to, it can change your settings, connect accounts and set up MCP
                servers. Each change shows in your chat with an Undo button. It never sees your
                passwords or keys.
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

/** The editor's switch for the same setting; Personal bots only. */
export function BotConfigureTruHub({
  environmentId,
  savedBot,
  draft,
  set,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly savedBot: Bot | undefined;
  readonly draft: BotDraft;
  readonly set: (patch: Partial<BotDraft>) => void;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  if (draft.kind !== "personal") return null;
  return (
    <div className="space-y-3 px-3 py-3.5 sm:px-4">
      {savedBot === undefined ? null : (
        <BotConfigureTruHubOffer
          environmentId={environmentId}
          bot={savedBot}
          canOperate={canOperate}
          onAnswered={(answered) => set(configureTruHubDraft(answered.toolPolicy.configureTruHub))}
        />
      )}
      <label className="flex items-start justify-between gap-4">
        <span className="min-w-0 space-y-1">
          <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <SlidersHorizontalIcon className="size-3.5 text-muted-foreground" aria-hidden />
            <T>Can set up The Hub for me</T>
          </span>
          <span className="block max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
            <T>
              In conversations you start and your routines, it can change your settings, connect
              accounts and set up MCP servers. Each change shows in the chat with Undo.
            </T>
          </span>
        </span>
        <Switch
          checked={draft.configureTruHub}
          disabled={!canOperate}
          onCheckedChange={(checked) =>
            set({ configureTruHub: Boolean(checked), configureTruHubChosen: true })
          }
          aria-label={gt`Can set up The Hub for me`}
        />
      </label>
    </div>
  );
}
