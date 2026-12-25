"use client";

import { useGT, T, Var, useMessages } from "gt-react";

import { CheckIcon } from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { useRef, useState } from "react";
import type { AgentSessionProjectCandidate } from "@t2code/contracts/agentSessions";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";

import { readProjects } from "../../state/entities";
import { agentSessionImport, agentSessionScan } from "../../state/agentSessions";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "@t2code/client-runtime/relative-time";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  createAgentHistoryImportState,
  describeAgentHistoryImportOutcome,
  filterCandidatesInWindow,
  runAgentHistoryImport,
  sinceIsoForWindow,
  type ImportWindow,
} from "../agentSessionImport/importHistory.logic";

type WindowChoice = ImportWindow;

function formatSource(source: AgentSessionProjectCandidate["sources"][number]): string {
  return source === "claudeAgent" ? "Claude" : "Codex";
}

export function ImportHistoryDialog({
  environmentId,
  environmentLabel,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  const scan = useEnvironmentQuery(
    environmentId === null ? null : agentSessionScan({ environmentId, input: {} }),
  );
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });
  const importStateRef = useRef(createAgentHistoryImportState());
  const importGenerationRef = useRef(0);
  const [windowChoice, setWindowChoice] = useState<WindowChoice>("recent");
  const [customDate, setCustomDate] = useState("");
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set());
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState("");

  const sinceIso = sinceIsoForWindow(windowChoice, customDate);
  const candidates = filterCandidatesInWindow(scan.data?.candidates ?? [], sinceIso);
  const selected = candidates.filter((candidate) => !deselected.has(candidate.path));

  const runImport = async () => {
    if (environmentId === null || selected.length === 0) return;
    setIsImporting(true);
    setImportError("");
    const importGeneration = ++importGenerationRef.current;
    const importState = importStateRef.current;
    const summary = await runAgentHistoryImport({
      environmentId,
      selection: selected,
      since: sinceIso,
      state: importState,
      isCancelled: () =>
        importGeneration !== importGenerationRef.current || importState !== importStateRef.current,
      commandIdPrefix: "settings:history-import",
      listProjects: () => readProjects(),
      createProject: (request) => createProject(request),
      importThreads: (request) => importThreads(request),
    });
    if (summary.interrupted) return;
    if (summary.shouldRefreshScan) scan.refresh();
    setIsImporting(false);
    const error = describeAgentHistoryImportOutcome({
      completedCount: summary.completedCount,
      selectionCount: selected.length,
      importedThreadCount: summary.importedThreadCount,
      skippedThreadCount: summary.skippedThreadCount,
    });
    if (error !== null) {
      setImportError(error);
      return;
    }
    toastManager.add({
      type: "success",
      title:
        summary.importedThreadCount === 1
          ? gt`Imported 1 conversation`
          : gt`Imported ${{ importedThreadCount: String(summary.importedThreadCount) }} conversations`,
      description:
        summary.importedThreadCount === 0
          ? gt`No new conversation history was found for the selected projects.`
          : gt`History is available in ${{
              value1: String(
                summary.completedCount === 1 ? "its project" : `${summary.completedCount} projects`,
              ),
            }} on ${{ environmentLabel: String(environmentLabel) }}.`,
    });
    onOpenChange(false);
  };

  const close = () => {
    importGenerationRef.current += 1;
    onOpenChange(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-xl overflow-hidden">
        <div className="flex min-h-0 flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle>
              <T>Import chat history</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Bring conversations from Claude Code and Codex on <Var>{environmentLabel}</Var> into
                T2 Code projects. Sending a message in an imported conversation continues it with
                the original agent.
              </T>
            </DialogDescription>
          </DialogHeader>

          <div
            data-slot="dialog-panel"
            className="space-y-4 bg-zinc-25/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5"
          >
            <div className="mt-2 grid gap-2">
              <div id="import-history-window-label" className="text-sm font-medium text-foreground">
                <T>How far back?</T>
              </div>
              <RadioGroup
                value={windowChoice}
                onValueChange={(value) => setWindowChoice(value as WindowChoice)}
                aria-labelledby="import-history-window-label"
                className="grid grid-cols-1"
              >
                <RadioPrimitive.Root
                  value="recent"
                  className={cn(
                    "relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-2.5 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-zinc-25 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary",
                  )}
                >
                  <RadioPrimitive.Indicator
                    className="grid size-4 shrink-0 place-items-center rounded-full border border-border data-checked:border-primary"
                    aria-hidden
                  >
                    <CheckIcon className="hidden size-3 data-checked:block text-primary" />
                  </RadioPrimitive.Indicator>
                  <span className="min-w-0 flex-1 text-sm text-foreground">
                    <T>Last 30 days</T>
                    <span className="block text-xs text-muted-foreground">
                      <T>Matches the onboarding import default.</T>
                    </span>
                  </span>
                </RadioPrimitive.Root>
                <RadioPrimitive.Root
                  value="all"
                  className={cn(
                    "relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-2.5 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-zinc-25 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary",
                  )}
                >
                  <RadioPrimitive.Indicator
                    className="grid size-4 shrink-0 place-items-center rounded-full border border-border data-checked:border-primary"
                    aria-hidden
                  >
                    <CheckIcon className="hidden size-3 data-checked:block text-primary" />
                  </RadioPrimitive.Indicator>
                  <span className="min-w-0 flex-1 text-sm text-foreground">
                    <T>All time</T>
                    <span className="block text-xs text-muted-foreground">
                      <T>
                        Large histories import in batches of 100 conversations per project; run
                        import again for the rest.
                      </T>
                    </span>
                  </span>
                </RadioPrimitive.Root>
                <RadioPrimitive.Root
                  value="custom"
                  className={cn(
                    "relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-2.5 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-zinc-25 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary",
                  )}
                >
                  <RadioPrimitive.Indicator
                    className="grid size-4 shrink-0 place-items-center rounded-full border border-border data-checked:border-primary"
                    aria-hidden
                  >
                    <CheckIcon className="hidden size-3 data-checked:block text-primary" />
                  </RadioPrimitive.Indicator>
                  <span className="min-w-0 flex-1 text-sm text-foreground">
                    <T>Since date</T>
                  </span>
                  <Input
                    type="date"
                    size="sm"
                    className="w-40"
                    value={customDate}
                    onChange={(event) => setCustomDate(event.target.value)}
                    onClick={(event) => event.stopPropagation()}
                    aria-label={gt`Import conversations modified since this date`}
                  />
                </RadioPrimitive.Root>
              </RadioGroup>
            </div>

            <div>
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-sm font-medium text-foreground">
                  <T>Projects</T>
                </div>
                {scan.data?.truncated === true ? (
                  <div className="text-xs text-muted-foreground" role="status">
                    <T>The scan hit its size limit, so older projects may be missing.</T>
                  </div>
                ) : null}
              </div>
              {scan.error !== null ? (
                <p className="mt-2 text-sm text-destructive">
                  <T>
                    Could not check <Var>{environmentLabel}</Var> for importable history.
                  </T>
                </p>
              ) : candidates.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  {scan.isPending
                    ? gt`Looking for importable history...`
                    : gt`No conversations found for this range.`}
                </p>
              ) : (
                <div className="mt-2 max-h-56 overflow-y-auto rounded-lg border border-border/60">
                  {candidates.map((candidate) => (
                    <label
                      key={candidate.path}
                      className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-border/50 px-3 py-2 last:border-b-0 hover:bg-accent/50"
                    >
                      <Checkbox
                        checked={!deselected.has(candidate.path)}
                        onCheckedChange={(checked) => {
                          setDeselected((previous) => {
                            const next = new Set(previous);
                            if (checked === true) next.delete(candidate.path);
                            else next.add(candidate.path);
                            return next;
                          });
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {candidate.path}
                      </span>
                      <span className="hidden shrink-0 whitespace-nowrap text-2xs text-muted-foreground sm:block">
                        {candidate.sources.map(formatSource).join(", ")} · {candidate.threadCount}{" "}
                        {candidate.threadCount === 1 ? "conversation" : "conversations"}
                        {candidate.lastActiveAt
                          ? ` · ${formatRelativeTimeLabel(candidate.lastActiveAt, m)}`
                          : ""}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {importError ? <p className="text-sm text-destructive">{importError}</p> : null}
          </div>

          <DialogFooter>
            <Button variant="ghost-muted" disabled={isImporting} onClick={close}>
              {importError ? gt`Close` : gt`Cancel`}
            </Button>
            <Button
              disabled={isImporting || selected.length === 0 || scan.error !== null}
              onClick={() => void runImport()}
            >
              {isImporting
                ? gt`Importing...`
                : gt`Import ${{ length: String(selected.length) }} ${{ value2: String(selected.length === 1 ? "project" : "projects") }}`}
            </Button>
          </DialogFooter>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
