import { isSpecThreadDrifted, isSpecThreadSteered } from "@t3tools/client-runtime/sakuban";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Section, SpecFileData, SpecWorkspace } from "@t3tools/shared/sakuban";
import { T } from "gt-react";
import { ArrowUpRightIcon, FileDiffIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useSakubanThreadTelemetry } from "~/state/sakuban";
import { SakubanMarkdown } from "./SakubanMarkdown";
import { SakubanProposalReview } from "./SakubanProposalReview";
import { SakubanRunMetrics } from "./SakubanRunTelemetry";
import { SakubanThreadDot, SakubanThreadStatusLabel } from "./SakubanThreadStatus";

export interface SakubanCompareViewProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspace: SpecWorkspace;
  readonly files: ReadonlyArray<SpecFileData>;
  readonly section: Section;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSelectSection?: ((ref: string) => void) | undefined;
  readonly onProposalApplied?: (() => void) | undefined;
  readonly onOpenSpecChanges?: ((threadId: ThreadId) => void) | undefined;
}

export function SakubanCompareView({
  environmentId,
  projectId,
  workspace,
  files,
  section,
  threads,
  onOpenThread,
  onSelectSection,
  onProposalApplied,
  onOpenSpecChanges,
}: SakubanCompareViewProps) {
  const [openProposalThreadIds, setOpenProposalThreadIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const telemetryById = useSakubanThreadTelemetry(environmentId, projectId, threads, true);

  const toggleProposals = (threadId: string) => {
    setOpenProposalThreadIds((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) {
        next.delete(threadId);
      } else {
        next.add(threadId);
      }
      return next;
    });
  };

  return (
    <div className="flex h-full min-h-0 divide-x divide-border overflow-hidden">
      <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto bg-background/60 p-4">
        <div className="flex flex-col gap-1">
          <span className="font-mono text-2xs text-muted-foreground">{section.ref}</span>
          <h2 className="text-base font-semibold text-foreground">{section.title}</h2>
        </div>
        {section.body.trim() ? (
          <SakubanMarkdown
            text={section.body}
            workspace={workspace}
            chapterKey={section.chapterKey}
            onSelectSection={onSelectSection ?? (() => {})}
            className="text-xs leading-relaxed text-foreground/85"
          />
        ) : (
          <div className="text-xs text-muted-foreground">
            <T>No prose yet.</T>
          </div>
        )}
      </aside>

      <div className="flex min-w-0 flex-1 divide-x divide-border overflow-x-auto">
        {threads.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
            <T>Select two or more threads on this section to compare runs side-by-side.</T>
          </div>
        ) : (
          threads.map((thread) => {
            const telemetry = telemetryById.get(thread.id) ?? null;
            const steered = isSpecThreadSteered(thread);
            const drifted = isSpecThreadDrifted(thread, workspace);
            const showingProposals = openProposalThreadIds.has(thread.id);
            const assistantPreview = telemetry?.latestAssistantPreview?.trim() ?? "";
            const isWorking =
              thread.latestRun?.status === "running" || thread.runtime?.status === "running";

            return (
              <div
                key={thread.id}
                className="flex min-w-72 flex-1 flex-col gap-3 overflow-y-auto p-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="truncate text-sm font-semibold text-foreground">
                      {thread.modelSelection.model}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <SakubanThreadDot thread={thread} />
                        <SakubanThreadStatusLabel thread={thread} />
                      </span>
                      {steered ? (
                        <Badge size="sm" variant="info">
                          <T>Steered</T>
                        </Badge>
                      ) : null}
                      {drifted ? (
                        onOpenSpecChanges ? (
                          <button
                            type="button"
                            onClick={() => onOpenSpecChanges(thread.id)}
                            className="cursor-pointer rounded transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <Badge size="sm" variant="warning">
                              <T>Spec changed</T>
                            </Badge>
                          </button>
                        ) : (
                          <Badge size="sm" variant="warning">
                            <T>Spec changed</T>
                          </Badge>
                        )
                      ) : null}
                    </div>
                    <SakubanRunMetrics thread={thread} telemetry={telemetry} variant="detailed" />
                  </div>
                  <Button size="xs" variant="outline" onClick={() => onOpenThread(thread.id)}>
                    <T>Open chat</T>
                    <ArrowUpRightIcon />
                  </Button>
                </div>

                <div className="rounded-lg border border-border/70 bg-card p-3 text-xs leading-relaxed text-foreground/90">
                  {assistantPreview.length > 0 ? (
                    <p className="whitespace-pre-wrap wrap-anywhere">{assistantPreview}</p>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <span className="text-2xs font-medium text-muted-foreground">
                        <T>Thread</T>
                      </span>
                      {thread.title ? (
                        <span className="text-foreground">{thread.title}</span>
                      ) : null}
                      {isWorking ? (
                        <span className="text-muted-foreground">
                          <T>Waiting for first reply…</T>
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-2">
                  <div>
                    <Button size="xs" variant="ghost" onClick={() => toggleProposals(thread.id)}>
                      <FileDiffIcon />
                      {showingProposals ? <T>Hide spec proposals</T> : <T>Review spec proposals</T>}
                    </Button>
                  </div>
                  {showingProposals ? (
                    <SakubanProposalReview
                      key={`${environmentId}:${thread.id}`}
                      thread={thread}
                      currentFiles={files}
                      onApplied={onProposalApplied ?? (() => {})}
                    />
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
