import { useAtomValue } from "@effect/atom-react";
import type { BotMemoryFact, EnvironmentId } from "@t3tools/contracts";
import { BOT_MEMORY_FACT_MAX_CHARS } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  LockIcon,
  PauseIcon,
  PencilIcon,
  RotateCcwIcon,
  Trash2Icon,
  UnlockIcon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function BotMemoryFactRow({
  environmentId,
  fact,
  ownerLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly fact: BotMemoryFact;
  /** Whose memory this is, such as a bot's name; omitted where the list is already one bot's. */
  readonly ownerLabel?: string;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canEdit = useAtomValue(botPlatformEnvironment.memoryUpdate.permissionAtom(environmentId));
  const update = useAtomCommand(botPlatformEnvironment.memoryUpdate);
  const pause = useAtomCommand(botPlatformEnvironment.memoryPause);
  const restore = useAtomCommand(botPlatformEnvironment.memoryRestore);
  const forget = useAtomCommand(botPlatformEnvironment.memoryForget);
  const target = { environmentId, input: { factId: fact.id } };

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    await action();
    setBusy(false);
  };

  const save = async () => {
    const text = draft?.trim() ?? "";
    if (text.length === 0 || text === fact.text) return setDraft(null);
    setBusy(true);
    const result = await update({ environmentId, input: { factId: fact.id, text } });
    setBusy(false);
    if (result._tag === "Success") setDraft(null);
  };

  const confirmForget = async () => {
    const confirmed = await (requestConfirmDialog(
      gt("Forget this memory? Bots stop seeing it right away."),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (confirmed) await run(() => forget(target));
  };

  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5 sm:px-4" data-state={fact.state}>
      {draft !== null ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Textarea
            autoFocus
            aria-label={gt("Memory text")}
            rows={2}
            maxLength={BOT_MEMORY_FACT_MAX_CHARS}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex justify-end gap-1">
            <Button size="xs" variant="ghost" onClick={() => setDraft(null)}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" type="submit" disabled={busy}>
              <T>Save</T>
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-sm text-foreground">{fact.text}</p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant="outline" size="sm">
          {fact.tier === "essential" ? gt("Always remembered") : gt("Looked up when relevant")}
        </Badge>
        <Badge variant="secondary" size="sm">
          {fact.scope === "shared"
            ? gt("Shared with all bots")
            : fact.scope === "project"
              ? gt("Project")
              : (ownerLabel ?? gt("This bot"))}
        </Badge>
        {fact.author === "bot" ? (
          <Badge variant="info" size="sm">
            <T>Learned by the bot</T>
          </Badge>
        ) : null}
        {canEdit && draft === null ? (
          <div className="ms-auto flex items-center gap-0.5">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              disabled={busy}
              aria-label={
                fact.userLocked ? gt("Let bots update this memory") : gt("Lock this memory")
              }
              onClick={() =>
                void run(() =>
                  update({
                    environmentId,
                    input: { factId: fact.id, userLocked: !fact.userLocked },
                  }),
                )
              }
            >
              {fact.userLocked ? <LockIcon /> : <UnlockIcon />}
            </Button>
            {fact.state !== "forgotten" ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={busy}
                aria-label={gt("Edit memory")}
                onClick={() => setDraft(fact.text)}
              >
                <PencilIcon />
              </Button>
            ) : null}
            {fact.state === "active" ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={busy}
                aria-label={gt("Pause memory")}
                onClick={() => void run(() => pause(target))}
              >
                <PauseIcon />
              </Button>
            ) : (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={busy}
                aria-label={gt("Restore memory")}
                onClick={() => void run(() => restore(target))}
              >
                <RotateCcwIcon />
              </Button>
            )}
            {fact.state !== "forgotten" ? (
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                disabled={busy}
                aria-label={gt("Forget memory")}
                onClick={() => void confirmForget()}
              >
                <Trash2Icon />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}
