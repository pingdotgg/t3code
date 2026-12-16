/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
// The owner's memory (fork/workflows/BOTS.md, "The owner's memory"): what bots were asked, answered, saw through MCP
// servers and chose to keep, newest first, with the recording switch and what deleting can't reach. An item's text
// can quote mail and web pages, so it is shown as plain text, never markdown or HTML.
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotMemoryItem, BotsMemoryListResult, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { BrainIcon, PencilIcon, RefreshCwIcon, SearchIcon, Trash2Icon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { formatFullTimestamp, formatRelativeTimeLabel } from "../../timestampFormat";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

const PAGE = 50;
/** Past this many characters or lines an item is shown collapsed, with "Show more". */
const COLLAPSED_CHARS = 480;
const COLLAPSED_LINES = 6;
const ALL = "__all__";
const ANY_SERVER = "*";
/** What delete-all asks to be typed, as the RPC requires it. */
const DELETE_ALL_PHRASE = "delete all memory";
/** A delete whose database log a reader still held: gone from the file, and from the log at its next checkpoint. */
const LOG_NOTE =
  "Deleted. The database's log still holds it until its next checkpoint, moments from now.";

const KIND_LABELS: Readonly<Record<BotMemoryItem["kind"], string>> = {
  task: "Task",
  seen: "Seen",
  fact: "Noted",
};

function failureText(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

const lastSegment = (path: string) => path.split(/[\\/]/).findLast((part) => part !== "") ?? path;

function isLong(text: string) {
  return text.length > COLLAPSED_CHARS || text.split("\n").length > COLLAPSED_LINES;
}

function SourceChip({ source }: { readonly source: string }) {
  if (source !== ANY_SERVER) {
    return (
      <Badge variant="outline" size="sm">
        {source}
      </Badge>
    );
  }
  const why = "Any server: the bot had no wall, so its task could reach every server it was given.";
  return (
    <SharedTooltipTrigger
      label={why}
      render={
        <Badge variant="outline" size="sm" tabIndex={0} aria-label={why}>
          any server
        </Badge>
      }
    />
  );
}

function MemoryRow({
  item,
  nowMs,
  onSave,
  onAskDelete,
  canChange,
}: {
  readonly item: BotMemoryItem;
  readonly nowMs: number;
  /** Saves the owner's text; resolves to the server's refusal, or null when saved. */
  readonly onSave: (item: BotMemoryItem, text: string) => Promise<string | null>;
  readonly onAskDelete: (item: BotMemoryItem) => void;
  readonly canChange: boolean;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const long = isLong(item.text);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const startEdit = () => {
    if (!canChange) return;
    setRefusal(null);
    setDraft(item.text);
  };
  const cancelEdit = () => {
    setDraft(null);
    setRefusal(null);
    rowRef.current?.focus();
  };
  const save = () => {
    if (draft === null || saving || draft.trim() === "") return;
    setSaving(true);
    void onSave(item, draft).then((refused) => {
      setSaving(false);
      if (refused !== null) {
        setRefusal(refused);
        return;
      }
      setDraft(null);
      rowRef.current?.focus();
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (event.target !== event.currentTarget || draft !== null) return;
    if (event.key === "Enter") {
      event.preventDefault();
      startEdit();
    } else if ((event.key === "Delete" || event.key === "Backspace") && canChange) {
      event.preventDefault();
      onAskDelete(item);
    }
  };
  return (
    <li
      ref={rowRef}
      tabIndex={0}
      aria-label={`${KIND_LABELS[item.kind]} from @${item.bot}, ${item.at.slice(0, 10)}`}
      aria-keyshortcuts={canChange ? "Enter Delete" : undefined}
      onKeyDown={onKeyDown}
      className="group flex flex-col gap-1.5 border-b border-border px-4 py-3 outline-none last:border-b-0 focus-visible:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Badge variant="secondary" size="sm">
          {KIND_LABELS[item.kind]}
        </Badge>
        <span className="font-medium text-foreground">@{item.bot}</span>
        <SharedTooltipTrigger
          label={item.project}
          render={<span tabIndex={-1}>{lastSegment(item.project)}</span>}
        />
        <SharedTooltipTrigger
          label={formatFullTimestamp(item.at, timestampFormat)}
          render={<time dateTime={item.at}>{formatRelativeTimeLabel(item.at, nowMs)}</time>}
        />
        {item.sources.map((source) => (
          <SourceChip key={source} source={source} />
        ))}
        {item.redacted ? (
          <Badge variant="warning" size="sm">
            secret removed
          </Badge>
        ) : null}
        {canChange && draft === null ? (
          <span className="ml-auto flex items-center gap-1">
            <Button size="icon-xs" variant="ghost" aria-label="Edit item" onClick={startEdit}>
              <PencilIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Delete item"
              onClick={() => onAskDelete(item)}
            >
              <Trash2Icon />
            </Button>
          </span>
        ) : null}
      </div>
      {draft === null ? (
        <>
          {/* Plain text: an item can quote mail and web pages, so it is never parsed as markdown or HTML. */}
          <p
            data-testid="memory-text"
            className={`whitespace-pre-wrap break-words text-sm text-foreground ${long && !open ? "line-clamp-6" : ""}`}
          >
            {item.text}
          </p>
          {long ? (
            <Button
              size="xs"
              variant="ghost"
              className="self-start"
              aria-expanded={open}
              onClick={() => setOpen((was) => !was)}
            >
              {open ? "Show less" : "Show more"}
            </Button>
          ) : null}
        </>
      ) : (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label="Edit item"
            autoFocus
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelEdit();
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                save();
              }
            }}
          />
          {refusal === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {refusal}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={saving || draft.trim() === ""} onClick={save}>
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button size="sm" variant="outline" disabled={saving} onClick={cancelEdit}>
              Cancel
            </Button>
            <span className="text-xs text-muted-foreground">
              Esc cancels, ⌘/Ctrl+Enter saves. A secret is never stored.
            </span>
          </div>
        </div>
      )}
    </li>
  );
}

interface Filters {
  readonly bot: string | null;
  readonly project: string | null;
  readonly text: string;
}

export function OwnerMemoryPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const canOperate = useAtomValue(serverEnvironment.listBotMemory.permissionAtom(environmentId));
  const listBotMemory = useAtomCommand(serverEnvironment.listBotMemory);
  const setRecording = useAtomCommand(serverEnvironment.setBotMemoryRecording);
  const updateBotMemory = useAtomCommand(serverEnvironment.updateBotMemory, {
    // A refusal (a secret in the edit) is shown beside the edit, not as a failure toast.
    reportFailure: false,
  });
  const deleteBotMemory = useAtomCommand(serverEnvironment.deleteBotMemory);
  const deleteAllBotMemory = useAtomCommand(serverEnvironment.deleteAllBotMemory);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const projects = useProjects().filter(
    (entry) => entry.environmentId === environmentId && entry.archivedAt == null,
  );

  const [filters, setFilters] = useState<Filters>({ bot: null, project: null, text: "" });
  const [searchDraft, setSearchDraft] = useState("");
  const [generation, setGeneration] = useState(0);
  // What was listed, and the read it answers: a newer read's filters show "Reading…" until it does.
  const key = JSON.stringify([environmentId, filters, generation]);
  const [listed, setListed] = useState<(BotsMemoryListResult & { readonly key: string }) | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BotMemoryItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletingAll, setDeletingAll] = useState<{ readonly typed: string } | null>(null);

  const inputOf = (before: string | null) => ({
    ...(filters.bot === null ? {} : { bot: filters.bot }),
    ...(filters.project === null ? {} : { project: filters.project }),
    ...(filters.text.trim() === "" ? {} : { text: filters.text.trim() }),
    ...(before === null ? {} : { before }),
    limit: PAGE,
  });

  const readFirst = useEffectEvent((forKey: string) => {
    void listBotMemory({ environmentId, input: inputOf(null) }).then((result) => {
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        setError(failureText(squashAtomCommandFailure(result)));
        return;
      }
      setError(null);
      setListed({ ...result.value, key: forKey });
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list is read through a guarded command, not a query: it reads again when the panel opens, the filters change, or the owner refreshes
  useEffect(() => {
    if (canOperate) readFirst(key);
  }, [canOperate, key]);

  const current = listed !== null && listed.key === key ? listed : null;

  const loadMore = () => {
    if (current === null || current.next === null || loadingMore) return;
    setLoadingMore(true);
    void listBotMemory({ environmentId, input: inputOf(current.next) }).then((result) => {
      setLoadingMore(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        setError(failureText(squashAtomCommandFailure(result)));
        return;
      }
      setListed((was) =>
        was === null || was.key !== key
          ? was
          : { ...result.value, items: [...was.items, ...result.value.items], key },
      );
    });
  };

  const onSearch = (event: FormEvent) => {
    event.preventDefault();
    setFilters((was) => ({ ...was, text: searchDraft }));
  };

  const onRecording = (enabled: boolean) => {
    if (switching) return;
    setSwitching(true);
    void setRecording({ environmentId, input: { enabled } }).then((result) => {
      setSwitching(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        setError(failureText(squashAtomCommandFailure(result)));
        return;
      }
      setListed((was) => (was === null ? was : { ...was, recording: result.value.recording }));
    });
  };

  const onSave = (item: BotMemoryItem, text: string) =>
    updateBotMemory({ environmentId, input: { key: item.key, text } }).then((result) => {
      if (AsyncResult.isFailure(result)) {
        return isAtomCommandInterrupted(result)
          ? "The edit was cut short."
          : failureText(squashAtomCommandFailure(result));
      }
      const { item: edited, walCleared } = result.value;
      setListed((was) =>
        was === null
          ? was
          : { ...was, items: was.items.map((one) => (one.key === edited.key ? edited : one)) },
      );
      setNote(walCleared ? null : LOG_NOTE);
      return null;
    });

  const confirmDelete = () => {
    if (deleteTarget === null || deleting) return;
    setDeleting(true);
    const target = deleteTarget;
    void deleteBotMemory({ environmentId, input: { key: target.key } }).then((result) => {
      setDeleting(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        setError(failureText(squashAtomCommandFailure(result)));
        return;
      }
      setDeleteTarget(null);
      setListed((was) =>
        was === null
          ? was
          : {
              ...was,
              items: was.items.filter((one) => one.key !== target.key),
              total: Math.max(0, was.total - (result.value.removed ? 1 : 0)),
            },
      );
      setNote(result.value.walCleared ? null : LOG_NOTE);
    });
  };

  const confirmDeleteAll = () => {
    if (deletingAll === null || deletingAll.typed !== DELETE_ALL_PHRASE || deleting) return;
    setDeleting(true);
    void deleteAllBotMemory({ environmentId, input: { confirm: DELETE_ALL_PHRASE } }).then(
      (result) => {
        setDeleting(false);
        if (AsyncResult.isFailure(result)) {
          if (isAtomCommandInterrupted(result)) return;
          setError(failureText(squashAtomCommandFailure(result)));
          return;
        }
        setDeletingAll(null);
        const { items, botMemories, walCleared } = result.value;
        setNote(
          `Deleted ${items.toLocaleString()} ${items === 1 ? "item" : "items"} and ${botMemories} ${botMemories === 1 ? "bot's" : "bots'"} own notes.${walCleared ? "" : ` ${LOG_NOTE}`}`,
        );
        setGeneration((n) => n + 1);
      },
    );
  };

  if (!canOperate) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BrainIcon />
            </EmptyMedia>
            <EmptyTitle>Memory needs operate access</EmptyTitle>
            <EmptyDescription>
              The owner's memory holds what bots saw in mail, calendars and other servers, so
              reading it needs the same access as changing it.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const bots = [...new Set((current?.items ?? []).map((item) => item.bot))].toSorted();
  const filtered = filters.bot !== null || filters.project !== null || filters.text.trim() !== "";
  const atCap = current !== null && current.total >= current.cap;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both">
      <section
        aria-label="Memory"
        className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-5 sm:px-6"
      >
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold text-foreground">Memory</h2>
            <p className="text-sm text-muted-foreground" data-testid="memory-count">
              {current === null
                ? "Reading…"
                : `${current.total.toLocaleString()} of ${current.cap.toLocaleString()} kept${
                    atCap ? ": the oldest go first" : ""
                  }`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Switch
                checked={current?.recording ?? true}
                disabled={current === null || switching}
                onCheckedChange={onRecording}
                aria-describedby="memory-recording-help"
              />
              Recording
            </label>
            <Button
              size="sm"
              variant="outline"
              disabled={current === null || current.total === 0}
              onClick={() => setDeletingAll({ typed: "" })}
            >
              Delete all memory…
            </Button>
            <Button
              size="sm"
              variant="outline"
              aria-label="Refresh memory"
              disabled={current === null}
              onClick={() => setGeneration((n) => n + 1)}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        </header>
        <p id="memory-recording-help" className="text-sm text-muted-foreground">
          {current?.recording === false
            ? "Recording is off: nothing new is kept, and what's here stays until you delete it."
            : "When a bot finishes a task, what it was asked and answered, what it saw through MCP servers, and the lines it chose to keep are recorded here, with any secrets removed."}
        </p>
        <Alert variant="info">
          <AlertTitle>What deleting can't reach</AlertTitle>
          <AlertDescription>
            Each bot run's own record (the message it was given and its answer), the task threads'
            transcripts until a thread is deleted, and the encrypted backups until they expire (at
            most 90 days).
          </AlertDescription>
        </Alert>

        <form className="flex flex-wrap items-center gap-2" onSubmit={onSearch} role="search">
          <div className="min-w-48 flex-1">
            <Input
              aria-label="Search memory"
              placeholder="Search memory, then press Enter"
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
            />
          </div>
          <Button type="submit" size="sm" variant="outline" aria-label="Search">
            <SearchIcon />
          </Button>
          <Select
            value={filters.bot ?? ALL}
            onValueChange={(value) =>
              setFilters((was) => ({ ...was, bot: value === ALL || value === null ? null : value }))
            }
          >
            <SelectTrigger aria-label="Bot" size="sm" className="w-40">
              <SelectValue>{filters.bot === null ? "All bots" : `@${filters.bot}`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL}>All bots</SelectItem>
              {[...new Set([...bots, ...(filters.bot === null ? [] : [filters.bot])])].map(
                (bot) => (
                  <SelectItem key={bot} value={bot}>
                    @{bot}
                  </SelectItem>
                ),
              )}
            </SelectPopup>
          </Select>
          <Select
            value={filters.project ?? ALL}
            onValueChange={(value) =>
              setFilters((was) => ({
                ...was,
                project: value === ALL || value === null ? null : value,
              }))
            }
          >
            <SelectTrigger aria-label="Project" size="sm" className="w-48">
              <SelectValue>
                {filters.project === null
                  ? "All projects"
                  : (projects.find((entry) => entry.workspaceRoot === filters.project)?.title ??
                    lastSegment(filters.project))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL}>All projects</SelectItem>
              {projects.map((entry) => (
                <SelectItem key={entry.workspaceRoot} value={entry.workspaceRoot}>
                  {entry.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </form>

        {note === null ? null : (
          <p role="status" className="text-sm text-muted-foreground">
            {note}
          </p>
        )}
        {error === null ? null : (
          <Alert variant="error">
            <AlertTitle>The memory couldn't be read or changed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {current !== null && current.items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BrainIcon />
              </EmptyMedia>
              <EmptyTitle>{filtered ? "Nothing matches" : "Nothing remembered yet"}</EmptyTitle>
              <EmptyDescription>
                {filtered
                  ? "Nothing in the memory matches this search and these filters."
                  : `What bots are asked and answer, what they see through MCP servers and what they choose to keep will appear here. Recording is ${current.recording ? "on" : "off"}.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : current === null ? null : (
          <ul aria-label="Remembered items" className="rounded-lg border border-border bg-card">
            {current.items.map((item) => (
              <MemoryRow
                key={item.key}
                item={item}
                nowMs={nowMs}
                canChange
                onSave={onSave}
                onAskDelete={setDeleteTarget}
              />
            ))}
          </ul>
        )}
        {current?.next ? (
          <Button
            variant="outline"
            size="sm"
            className="self-center"
            disabled={loadingMore}
            onClick={loadMore}
          >
            Load more
          </Button>
        ) : null}
      </section>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this item?</AlertDialogTitle>
            <AlertDialogDescription>
              It's removed from the memory and overwritten in the database. The places above that
              deleting can't reach keep their copies.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              Cancel
            </AlertDialogClose>
            <Button variant="destructive" disabled={deleting} onClick={confirmDelete}>
              {deleting ? "Deleting…" : "Delete item"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog
        open={deletingAll !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletingAll(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete all memory?</AlertDialogTitle>
            <AlertDialogDescription>
              Every item goes, and every bot's own notes with them; the bots themselves stay. This
              can't be undone. Type "{DELETE_ALL_PHRASE}" to confirm.
            </AlertDialogDescription>
            <Input
              aria-label={`Type ${DELETE_ALL_PHRASE} to confirm`}
              value={deletingAll?.typed ?? ""}
              onChange={(event) => setDeletingAll({ typed: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") confirmDeleteAll();
              }}
            />
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              Cancel
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={deleting || deletingAll?.typed !== DELETE_ALL_PHRASE}
              onClick={confirmDeleteAll}
            >
              {deleting ? "Deleting…" : "Delete all memory"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
