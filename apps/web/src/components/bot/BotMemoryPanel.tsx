import { useAtomValue } from "@effect/atom-react";
import { parseBotMemoryEntries } from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { BOT_MEMORY_MAX_CHARS, type EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const INITIAL_VISIBLE_MEMORIES = 5;

export function BotMemoryPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.botMemoryUpdate.permissionAtom(environmentId));
  const updateMemory = useAtomCommand(serverEnvironment.botMemoryUpdate, {
    reportFailure: false,
  });

  const [adding, setAdding] = useState(false);
  const [quickEntry, setQuickEntry] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editorDraft, setEditorDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const content = memoryQuery.data?.content ?? "";
  const entries = parseBotMemoryEntries(content);
  const entryCounts = new Map<string, number>();
  const keyedEntries = entries.map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
  const visibleEntries = expanded ? keyedEntries : keyedEntries.slice(0, INITIAL_VISIBLE_MEMORIES);
  const hiddenCount = keyedEntries.length - visibleEntries.length;

  const openEditor = () => {
    setEditorDraft(content);
    setDialogOpen(true);
  };

  const handleQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    const entry = quickEntry.trim();
    if (!canUpdate || saving || entry.length === 0) return;
    setSaving(true);
    const result = await updateMemory({
      environmentId,
      input: { mode: "append", entry },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setQuickEntry("");
      setAdding(false);
      memoryQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save memory note`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleSaveAll = async () => {
    if (!canUpdate || saving) return;
    setSaving(true);
    const result = await updateMemory({
      environmentId,
      input: { mode: "replace", content: editorDraft },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDialogOpen(false);
      memoryQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <>
      <ThreadDetailsSection
        headingId="bot-details-memory-heading"
        title={gt`Memory`}
        data-bot-memory-panel
        actions={
          canUpdate ? (
            <div className="flex items-center gap-0.5">
              <SharedTooltipTrigger
                label={gt`Add memory note`}
                side="left"
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Add memory note`}
                    onClick={() => setAdding((value) => !value)}
                  >
                    <PlusIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  </ThreadDetailsControl>
                }
              />
              <SharedTooltipTrigger
                label={gt`Edit MEMORY.md`}
                side="left"
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Edit MEMORY.md`}
                    onClick={openEditor}
                  >
                    <PencilIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  </ThreadDetailsControl>
                }
              />
            </div>
          ) : null
        }
      >
        <div className="flex flex-col gap-2 px-2.5 pb-0.5">
          {adding ? (
            <form
              onSubmit={(event) => void handleQuickAdd(event)}
              className="flex flex-col gap-1.5"
            >
              <Input
                size="sm"
                value={quickEntry}
                disabled={saving}
                maxLength={500}
                placeholder={gt`Remember a preference, convention, or constraint…`}
                aria-label={gt`New memory note`}
                onChange={(event) => setQuickEntry(event.target.value)}
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={saving}
                  onClick={() => {
                    setAdding(false);
                    setQuickEntry("");
                  }}
                >
                  {gt`Cancel`}
                </Button>
                <Button
                  type="submit"
                  size="xs"
                  variant="default"
                  disabled={saving || quickEntry.trim().length === 0}
                >
                  {saving ? <Spinner size="xs" /> : null}
                  {gt({ context: "verb, add a memory note" })`Add`}
                </Button>
              </div>
            </form>
          ) : null}

          {entries.length > 0 ? (
            <div className="flex flex-col gap-1">
              <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
                {visibleEntries.map((entry) => (
                  <li key={entry.key} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-1.5">
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {entry.number}
                    </span>
                    <span className="min-w-0 break-words">{entry.text}</span>
                  </li>
                ))}
              </ol>
              {hiddenCount > 0 || expanded ? (
                <div className="flex justify-start">
                  <Button
                    size="micro"
                    variant="ghost-muted"
                    onClick={() => setExpanded((value) => !value)}
                  >
                    {expanded ? gt`Show less` : gt`Show ${{ count: hiddenCount }} more`}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
          )}
        </div>
      </ThreadDetailsSection>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Bot memory`}</DialogTitle>
            <DialogDescription>
              {gt`Persistent notes saved in MEMORY.md for Bot to recall across conversations.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              rows={12}
              value={editorDraft}
              disabled={saving}
              maxLength={BOT_MEMORY_MAX_CHARS}
              aria-label={gt`MEMORY.md contents`}
              onChange={(event) => setEditorDraft(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <span className="mr-auto text-2xs tabular-nums text-muted-foreground">
              {editorDraft.length}/{BOT_MEMORY_MAX_CHARS}
            </span>
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => setDialogOpen(false)}
            >
              {gt`Cancel`}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving}
              onClick={() => void handleSaveAll()}
            >
              {saving ? <Spinner size="xs" /> : null}
              {gt`Save`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
