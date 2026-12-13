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
import { BrainIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type FormEvent, type KeyboardEvent } from "react";

import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";

const PAGE = 50;
/** Past this many characters or lines an item is shown collapsed, with "Show more". */
const COLLAPSED_CHARS = 480;
const COLLAPSED_LINES = 6;
const ALL = "__all__";
const ANY_SERVER = "*";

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

function MemoryRow({ item }: { readonly item: BotMemoryItem }) {
  const long = isLong(item.text);
  const [open, setOpen] = useState(false);
  const toggle = () => {
    if (long) setOpen((was) => !was);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      event.preventDefault();
      toggle();
    }
  };
  return (
    <li
      tabIndex={0}
      aria-label={`${KIND_LABELS[item.kind]} from @${item.bot}, ${item.at.slice(0, 10)}`}
      onKeyDown={onKeyDown}
      className="flex flex-col gap-1.5 border-b border-border px-4 py-3 outline-none last:border-b-0 focus-visible:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
        <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
        {item.sources.map((source) => (
          <SourceChip key={source} source={source} />
        ))}
        {item.redacted ? (
          <Badge variant="warning" size="sm">
            secret removed
          </Badge>
        ) : null}
      </div>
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
          onClick={toggle}
        >
          {open ? "Show less" : "Show more"}
        </Button>
      ) : null}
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
              <MemoryRow key={item.key} item={item} />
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

        <Alert variant="info">
          <AlertTitle>What deleting can't reach</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              <li>Each bot run's own record: the message it was given and its answer.</li>
              <li>The task threads' transcripts, until a thread is deleted.</li>
              <li>The encrypted backups, until they expire (at most 90 days).</li>
            </ul>
          </AlertDescription>
        </Alert>
      </section>
    </div>
  );
}
