import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { CopyIcon, TerminalIcon, Trash2Icon } from "lucide-react";
import { clipboardNavigator } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { clearGitConsoleEntries, formatGitConsoleOutput, gitConsoleAtom } from "./gitConsoleStore";
import { formatGitExactSecondTimestamp } from "./gitTimestamp";
import { HistoryNotice } from "./HistoryControls";
import type { HistoryTarget } from "./windows";

export function ConsoleTab({ target }: { readonly target: HistoryTarget }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const records = useAtomValue(gitConsoleAtom(target));

  const copyAll = () => {
    const output = formatGitConsoleOutput(records);
    if (!output) return;
    void clipboardNavigator().clipboard?.writeText(output);
    toastManager.add({ type: "success", title: gt("Copied Git console output") });
  };

  return (
    <section
      aria-label={gt("Git Console")}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <TerminalIcon size={14} className="text-muted-foreground" aria-hidden />
          <span>{gt("Git Console")}</span>
          <span className="text-muted-foreground">({records.length})</span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={records.length === 0}
            onClick={copyAll}
          >
            <CopyIcon aria-hidden />
            {gt("Copy Output")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={records.length === 0}
            onClick={() => clearGitConsoleEntries(target)}
          >
            <Trash2Icon aria-hidden />
            {gt("Clear Console")}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto divide-y">
        {records.length === 0 ? (
          <HistoryNotice
            message={gt(
              "Git commands executed from this window appear here with exit codes and hook output.",
            )}
          />
        ) : (
          records.map(({ key, entry }) => (
            <article key={key} className="grid gap-1 px-3 py-2 font-mono text-2xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <time
                    dateTime={entry.timestamp}
                    className="shrink-0 text-muted-foreground tabular-nums"
                  >
                    {formatGitExactSecondTimestamp(entry.timestamp, timestampFormat)}
                  </time>
                  <span className="min-w-0 truncate font-semibold text-foreground">
                    {`$ ${entry.command.join(" ")}`}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="text-muted-foreground tabular-nums">{`${entry.durationMs} ms`}</span>
                  <span
                    className={
                      entry.exitCode === 0
                        ? "rounded bg-success/15 px-1.5 py-0.5 text-success"
                        : "rounded bg-destructive/15 px-1.5 py-0.5 font-semibold text-destructive"
                    }
                  >
                    {gt("exit {code}", { code: entry.exitCode })}
                  </span>
                </div>
              </div>
              {entry.stdout.trim() ? (
                <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted/40 p-2 text-foreground/90">
                  {entry.stdout.trim()}
                </pre>
              ) : null}
              {entry.stderr.trim() ? (
                <pre
                  className={
                    entry.exitCode === 0
                      ? "overflow-x-auto whitespace-pre-wrap rounded bg-muted/40 p-2 text-muted-foreground"
                      : "overflow-x-auto whitespace-pre-wrap rounded bg-destructive/10 p-2 text-destructive"
                  }
                >
                  {entry.stderr.trim()}
                </pre>
              ) : null}
            </article>
          ))
        )}
      </div>
    </section>
  );
}
