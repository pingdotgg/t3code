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

function isMemoryConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "BotMemoryError" &&
    "reason" in error &&
    error.reason === "conflict"
  );
}

export function BotMemoryPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return <BotMemoryPanelContent key={environmentId} environmentId={environmentId} />;
}

function BotMemoryPanelContent({ environmentId }: { readonly environmentId: EnvironmentId }) {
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
  const [baseRevision, setBaseRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [conflictBaseUpdatedAt, setConflictBaseUpdatedAt] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const snapshot = memoryQuery.data;
  const loading = snapshot === null && memoryQuery.isPending;
  const errorMessage = snapshot === null ? memoryQuery.error : null;
  const content = snapshot?.content ?? "";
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
    if (snapshot === null) return;
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
    setDialogOpen(true);
  };

  const reloadLatestIntoEditor = () => {
    const staleAfterConflict =
      conflictBaseUpdatedAt !== null &&
      memoryQuery.dataUpdatedAt <= conflictBaseUpdatedAt &&
      snapshot?.revision === baseRevision;
    if (memoryQuery.error !== null || snapshot === null || staleAfterConflict) {
      memoryQuery.refresh();
      return;
    }
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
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
    if (!canUpdate || saving || conflict) return;
    setSaving(true);
    const result = await updateMemory({
      environmentId,
      input: {
        mode: "replace",
        content: editorDraft,
        ...(baseRevision !== null ? { expectedRevision: baseRevision } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setConflict(false);
      setConflictBaseUpdatedAt(null);
      setDialogOpen(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isMemoryConflictError(failure)) {
        setConflict(true);
        setConflictBaseUpdatedAt(memoryQuery.dataUpdatedAt);
        memoryQuery.refresh();
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot memory`,
          description: thrownErrorMessage(failure, m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <>
      <ThreadDetailsSection
        headingId="bot-details-memory-heading"
        title={gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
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
                    disabled={snapshot === null}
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

          {loading ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner size="xs" />
              {gt`Loading memory…`}
            </p>
          ) : errorMessage !== null ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-words text-destructive-foreground">
                {errorMessage.trim() === "" ? gt`Could not load memory.` : errorMessage}
              </span>
              <Button size="xs" variant="outline" onClick={() => memoryQuery.refresh()}>
                {gt`Retry`}
              </Button>
            </div>
          ) : entries.length > 0 ? (
            <div className="flex flex-col gap-1">
              <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
                {visibleEntries.map((entry) => (
                  <li key={entry.key} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-1.5">
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {entry.number}
                    </span>
                    <span data-privacy="message" className="min-w-0 break-words">
                      {entry.text}
                    </span>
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

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setConflict(false);
            setConflictBaseUpdatedAt(null);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Bot memory`}</DialogTitle>
            <DialogDescription>
              {gt`Persistent notes saved in MEMORY.md for Bot to recall across conversations.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              {conflict ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>
                      {gt`MEMORY.md changed while you were editing. Reload the latest version before saving.`}
                    </span>
                    {memoryQuery.error !== null ? (
                      <span className="text-destructive">{memoryQuery.error}</span>
                    ) : null}
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={saving || memoryQuery.isPending}
                    onClick={reloadLatestIntoEditor}
                  >
                    {memoryQuery.isPending ? <Spinner size="xs" /> : null}
                    {gt`Reload latest`}
                  </Button>
                </div>
              ) : null}
              <Textarea
                rows={12}
                value={editorDraft}
                disabled={saving}
                maxLength={BOT_MEMORY_MAX_CHARS}
                aria-label={gt`MEMORY.md contents`}
                onChange={(event) => setEditorDraft(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <span className="mr-auto text-2xs tabular-nums text-muted-foreground">
              {editorDraft.length}/{BOT_MEMORY_MAX_CHARS}
            </span>
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => {
                setConflict(false);
                setConflictBaseUpdatedAt(null);
                setDialogOpen(false);
              }}
            >
              {gt`Cancel`}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || conflict}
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
