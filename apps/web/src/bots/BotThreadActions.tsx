import { useAtomValue } from "@effect/atom-react";
import {
  isBotHomeProject,
  IsoDateTime,
  type Bot,
  type BotId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { CatalogCombobox } from "../components/settings/CatalogCombobox";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useQuietThreadShell, useQuietThreadShells } from "../state/entities";
import { useEnvironmentQueryData } from "../state/query";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { BotAvatar } from "./BotAvatar";
import { botEnvironment } from "./state";

function BotSettledBanner({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const settledAt = shell?.settledOverride === "settled" ? shell.settledAt : null;
  const bot = useEnvironmentQueryData(
    settledAt
      ? botEnvironment.threadAttribution({
          environmentId: threadRef.environmentId,
          input: {
            kind: "settlement",
            threadId: threadRef.threadId,
            settledAt: IsoDateTime.make(settledAt),
          },
        })
      : null,
  );
  const restore = useOrchestrationCommand(
    threadEnvironment.unsettle,
    undefined,
    threadTriagePermitted,
  );
  const [restoring, setRestoring] = useState(false);
  if (bot === null) return null;

  const description = gt`Bot “${{ name: bot.name }}” moved this thread to Settled after finishing its task. Thread history is kept.`;

  return (
    <aside className="flex min-w-0 max-w-[min(27rem,65%)] items-center gap-1 rounded-md bg-muted/60 px-2 py-0.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]">
      <BotAvatar avatar={bot.avatar} />
      <SharedTooltipTrigger render={<span className="line-clamp-2 min-w-0" />} label={description}>
        {description}
      </SharedTooltipTrigger>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={restoring || !threadTriagePermitted(threadRef.environmentId)}
        onClick={async () => {
          setRestoring(true);
          try {
            await restore({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, reason: "user" },
            });
          } catch (error) {
            console.error(error);
          }
          setRestoring(false);
        }}
      >
        <T>Restore</T>
      </Button>
    </aside>
  );
}

function HandoffPicker({
  botId,
  environmentId,
  onDone,
}: {
  botId: BotId;
  environmentId: EnvironmentId;
  onDone: () => void;
}) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const handTo = useAtomCommand(botEnvironment.handTo, { reportFailure: false });
  const [threadId, selectThread] = useState<ThreadId | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const options = threads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.archivedAt === null &&
        !isBotHomeProject(thread.projectId),
    )
    .map((thread) => ({ id: thread.id, name: thread.title }));

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (threadId === null || saving) return;
        setSaving(true);
        setFailed(false);
        try {
          const result = await handTo({ environmentId, input: { botId, threadId } });
          if (AsyncResult.isSuccess(result)) onDone();
          else setFailed(true);
        } catch {
          setFailed(true);
        }
        setSaving(false);
      }}
    >
      <DialogPanel>
        <CatalogCombobox
          items={options}
          label={gt`Project thread`}
          placeholder={gt`Find a project thread`}
          empty={<T>No matching threads</T>}
          value={threadId ?? ""}
          onChange={(id) => selectThread(options.find((thread) => thread.id === id)?.id ?? null)}
          disabled={saving}
        />
        {failed && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            <T>Could not hand off the thread.</T>
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button type="submit" disabled={threadId === null || saving}>
          <T>Hand off thread</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

function BotHandoffControl({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const canHandOff = useAtomValue(botEnvironment.handTo.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  if (!canHandOff) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" size="xs" variant="ghost" />}>
        <T>Hand a thread to Bot</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Hand a thread to Bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>The Bot can send messages, stop work, and settle the selected project thread.</T>
          </DialogDescription>
        </DialogHeader>
        {open && (
          <HandoffPicker
            botId={bot.id}
            environmentId={environmentId}
            onDone={() => setOpen(false)}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function BotThreadActions({
  threadRef,
  bot,
}: {
  threadRef: ScopedThreadRef;
  bot: Bot | undefined;
}) {
  return bot === undefined ? (
    <BotSettledBanner key={threadRef.threadId} threadRef={threadRef} />
  ) : (
    <BotHandoffControl key={bot.id} bot={bot} environmentId={threadRef.environmentId} />
  );
}
