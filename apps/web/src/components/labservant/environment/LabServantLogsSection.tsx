import type {
  EnvironmentId,
  LabServantLogCursor,
  LabServantLogEntry,
  LabServantLogFile,
} from "@t3tools/contracts";
import { ChevronRightIcon, ScrollTextIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { requestConfirmDialog } from "../../../confirmDialog";
import { formatBytes } from "../../../lib/formatBytes";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import {
  filterLabServantLogEntries,
  followLabServantLog,
  type LabServantLogLevel,
  labservantLogTone,
} from "./labservantEnvironment.logic";
import { useLabServantAct, useLabServantRead } from "./useLabServantCommands";

const FOLLOW_INTERVAL_MS = 3000;

const LEVEL_LABELS: Record<LabServantLogLevel, string> = {
  all: msg("All levels"),
  warnings: msg("Warnings and errors"),
  errors: msg("Errors"),
};

const TONE_BADGE = {
  error: "error",
  warning: "warning",
  info: "info",
  debug: "outline",
} as const;

const shortPath = (path: string) => path.replace(/^storage\/logs\//, "");

function LogEntryRow({ entry }: { entry: LabServantLogEntry }) {
  const [open, setOpen] = useState(false);
  const tone = labservantLogTone(entry.level);
  const expandable = entry.details !== "";
  return (
    <li
      className={cn(
        "border-l-2",
        tone === "error"
          ? "border-l-destructive"
          : tone === "warning"
            ? "border-l-warning"
            : "border-l-transparent",
      )}
    >
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-start gap-1.5 rounded-r-md px-1.5 py-1 text-left hover:bg-accent/60"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "mt-0.5 size-3 shrink-0 text-muted-foreground",
            open && "rotate-90",
            !expandable && "invisible",
          )}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <Badge size="sm" variant={TONE_BADGE[tone]}>
              {entry.level}
            </Badge>
            <span className="truncate font-mono text-2xs text-muted-foreground tabular-nums">
              {entry.time}
            </span>
          </span>
          <span className={cn("break-words font-mono text-2xs", !open && "line-clamp-2")}>
            {entry.message}
          </span>
        </span>
      </button>
      {open && expandable ? (
        <pre className="mx-1.5 mb-1.5 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 px-2 py-1.5 font-mono text-2xs text-muted-foreground">
          {entry.details}
        </pre>
      ) : null}
    </li>
  );
}

/** One log file, newest first, with a level filter and search; follow polls only while shown. */
export function LabServantLogsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly target: string;
  /** The surface showing the section is visible; follow pauses otherwise. */
  readonly visible: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { canRead, read } = useLabServantRead(props.environmentId, true);
  const { canAct, act } = useLabServantAct(props.environmentId);
  const [files, setFiles] = useState<ReadonlyArray<LabServantLogFile> | null>(null);
  const [file, setFile] = useState("");
  const [entries, setEntries] = useState<ReadonlyArray<LabServantLogEntry> | null>(null);
  const [cursor, setCursor] = useState<LabServantLogCursor | null>(null);
  const [olderFrom, setOlderFrom] = useState<number | null>(null);
  const [level, setLevel] = useState<LabServantLogLevel>("all");
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  // Reads started for an earlier file, or before a clear, are dropped when they land.
  const generation = useRef(0);
  const following = useRef(false);

  const fetchFiles = useEffectEvent((target: string) => read({ _tag: "logs.list", target }));
  const fetchTail = useEffectEvent((target: string, path: string) =>
    read({ _tag: "logs.read", target, file: path }),
  );
  const readForward = useEffectEvent(async () => {
    if (cursor === null || document.hidden || following.current) return;
    const started = generation.current;
    following.current = true;
    const result = await read({
      _tag: "logs.read",
      target: props.target,
      file,
      after: cursor,
    }).finally(() => {
      following.current = false;
    });
    if (result === null || started !== generation.current) return;
    setEntries((shown) => followLabServantLog(shown ?? [], result));
    setCursor(result.cursor);
    if (result.rotated) setOlderFrom(result.truncated ? result.from : null);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lists the checkout's log files on the server
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void fetchFiles(props.target).then((result) => {
      if (!active) return;
      const list = result?.files ?? [];
      setFiles(list);
      setFile((current) =>
        list.some((entry) => entry.path === current)
          ? current
          : (list.find((entry) => entry.kind === "laravel")?.path ?? list[0]?.path ?? ""),
      );
    });
    return () => {
      active = false;
    };
  }, [canRead, props.target]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the chosen file's tail from the server
  useEffect(() => {
    if (!canRead || file === "") return;
    let active = true;
    generation.current += 1;
    void fetchTail(props.target, file).then((result) => {
      if (!active) return;
      setEntries(result?.entries ?? []);
      setCursor(result?.cursor ?? null);
      setOlderFrom(result?.truncated === true ? result.from : null);
    });
    return () => {
      active = false;
    };
  }, [canRead, file, props.target]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow mode polls the server's forward cursor while the section is shown
  useEffect(() => {
    if (!follow || !props.visible || !canRead || file === "") return;
    const timer = window.setInterval(() => void readForward(), FOLLOW_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [follow, props.visible, canRead, file]);

  const clearLog = async () => {
    const confirmed = await (requestConfirmDialog(
      gt("Clear {file}? It empties the log file; Laravel keeps writing to it.", {
        file: shortPath(file),
      }),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    // Another file picked while the clear runs keeps its own entries.
    const selected = generation.current;
    if ((await act({ _tag: "logs.clear", target: props.target, file })) === null) return;
    if (selected !== generation.current) return;
    generation.current += 1;
    const started = generation.current;
    const result = await read({ _tag: "logs.read", target: props.target, file });
    if (started !== generation.current) return;
    setEntries(result?.entries ?? []);
    setCursor(result?.cursor ?? null);
    setOlderFrom(result?.truncated === true ? result.from : null);
  };

  const loadOlder = async () => {
    if (olderFrom === null) return;
    const started = generation.current;
    const result = await read({ _tag: "logs.read", target: props.target, file, before: olderFrom });
    if (result === null || started !== generation.current) return;
    setEntries((shown) => [...(shown ?? []), ...result.entries]);
    setOlderFrom(result.truncated && result.from > 0 ? result.from : null);
  };

  if (!canRead) {
    return (
      <p className="px-2 py-1.5 text-muted-foreground text-xs">
        <T>This connection can't read the checkout's logs.</T>
      </p>
    );
  }
  if (files !== null && files.length === 0) {
    return (
      <div className="flex flex-col items-center gap-1 px-2 py-4 text-center">
        <ScrollTextIcon aria-hidden className="size-5 text-muted-foreground/60" />
        <p className="text-xs font-medium">
          <T>No log files yet</T>
        </p>
        <p className="text-2xs text-muted-foreground">
          <T>Laravel writes to storage/logs when something is logged.</T>
        </p>
      </div>
    );
  }
  const shown = filterLabServantLogEntries(entries ?? [], level, query);
  const current = files?.find((entry) => entry.path === file);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5 px-2">
        <Select
          value={file}
          onValueChange={(value) => {
            generation.current += 1;
            setFile(String(value ?? ""));
            setEntries(null);
            setCursor(null);
          }}
        >
          <SelectTrigger size="compact" className="min-w-0 flex-1" aria-label={gt("Log file")}>
            <SelectValue>{current ? shortPath(current.path) : gt("Log file")}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {(files ?? []).map((entry) => (
              <SelectItem key={entry.path} value={entry.path}>
                <span className="flex items-baseline gap-2">
                  <span className="font-mono text-xs">{shortPath(entry.path)}</span>
                  <span className="text-muted-foreground text-xs">{formatBytes(entry.size)}</span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={level}
          onValueChange={(value) =>
            setLevel(value === "errors" || value === "warnings" ? value : "all")
          }
        >
          <SelectTrigger size="compact" className="w-40" aria-label={gt("Log level")}>
            <SelectValue>{resolve(LEVEL_LABELS[level])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(["all", "warnings", "errors"] as const).map((option) => (
              <SelectItem key={option} value={option}>
                {resolve(LEVEL_LABELS[option])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="flex items-center gap-2 px-2">
        <Input
          type="search"
          size="compact"
          className="min-w-0 flex-1"
          placeholder={gt("Search messages and stack traces")}
          aria-label={gt("Search logs")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Label className="shrink-0">
          <Switch size="sm" checked={follow} onCheckedChange={(next) => setFollow(next)} />
          <T context="switch label, keep reading new log entries">Follow</T>
        </Label>
      </div>
      {entries === null ? (
        <p className="px-2 text-2xs text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : shown.length === 0 ? (
        <p className="px-2 text-2xs text-muted-foreground">
          {query !== "" || level !== "all" ? gt("No matching entries") : gt("This log is empty")}
        </p>
      ) : (
        <ul className="flex flex-col">
          {shown.map((entry) => (
            <LogEntryRow key={`${entry.offset}:${entry.time}`} entry={entry} />
          ))}
        </ul>
      )}
      <footer className="flex items-center justify-between gap-2 px-2 pt-1">
        {olderFrom !== null ? (
          <Button size="xs" variant="ghost" onClick={() => void loadOlder()}>
            <T>Load older entries</T>
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="xs"
          variant="ghost"
          disabled={!canAct || file === "" || current?.size === 0}
          onClick={() => void clearLog()}
        >
          <T context="verb, button, empty the log file">Clear log</T>
        </Button>
      </footer>
    </div>
  );
}
