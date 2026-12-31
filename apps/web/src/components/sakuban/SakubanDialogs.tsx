import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RunScope, Section, SpecFileData } from "@t3tools/shared/sakuban";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { GitCommitHorizontalIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { sakubanEnvironment } from "~/state/sakuban";
import { RelativeTime } from "../RelativeTime";
import { DiffPreview, SakubanProposalReview } from "./SakubanProposalReview";
import { SakubanThreadDot, useThreadModelLabel } from "./SakubanThreadStatus";

export function SakubanHistoryPanel({
  environmentId,
  projectId,
  section,
  gitBranch,
  dirtySpecFiles,
  draftMessage,
  onDraftMessageChange,
  onCheckpoint,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly section: Section | null;
  readonly gitBranch: string | null;
  readonly dirtySpecFiles: ReadonlyArray<string>;
  readonly draftMessage: string;
  readonly onDraftMessageChange: (next: string) => void;
  readonly onCheckpoint: (message: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [committing, setCommitting] = useState(false);
  const canCheckpoint = useAtomValue(sakubanEnvironment.checkpoint.permissionAtom(environmentId));

  const historyQuery = useEnvironmentQuery(
    section !== null
      ? sakubanEnvironment.sectionHistoryQuery({
          environmentId,
          input: { projectId, sectionRef: section.ref },
        })
      : null,
  );

  const commits = (historyQuery.data?.versions ?? [])
    .map((version) => version.commit)
    .filter((commit) => commit !== null);

  const handleCommit = async () => {
    const trimmed = draftMessage.trim();
    if (!canCheckpoint || !trimmed || committing) return;
    setCommitting(true);
    const ok = await onCheckpoint(trimmed);
    setCommitting(false);
    if (ok) {
      onDraftMessageChange("");
      historyQuery.refresh();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="truncate text-sm font-semibold text-foreground">
            <T>Spec history</T>
          </h2>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {gitBranch ? (
              <T>
                Branch{" "}
                <span className="font-mono text-foreground">
                  <Var>{gitBranch}</Var>
                </span>
              </T>
            ) : (
              <T>Checkpoint spec changes and review commit history.</T>
            )}
          </div>
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {dirtySpecFiles.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                <T>Uncommitted spec changes</T>
              </span>
              <Badge size="sm" variant="warning">
                +<Var>{dirtySpecFiles.length}</Var>
              </Badge>
            </div>
            <ul className="flex flex-col gap-0.5 text-2xs text-muted-foreground">
              {dirtySpecFiles.map((file) => (
                <li key={file} className="truncate font-mono">
                  {file}
                </li>
              ))}
            </ul>
            {canCheckpoint ? (
              <form
                className="mt-1 flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleCommit();
                }}
              >
                <Input
                  size="sm"
                  placeholder={gt`Checkpoint commit message…`}
                  value={draftMessage}
                  onChange={(event) => onDraftMessageChange(event.target.value)}
                  disabled={committing}
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={committing || draftMessage.trim().length === 0}
                >
                  {committing ? <T>Committing…</T> : <T>Commit</T>}
                </Button>
              </form>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>Read-only access: you cannot create checkpoint commits on this environment.</T>
              </p>
            )}
          </div>
        ) : (
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            <T>Working tree for spec files is clean.</T>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {section ? (
              <T>
                Commits touching{" "}
                <span className="text-foreground">
                  <Var>{section.title}</Var>
                </span>
              </T>
            ) : (
              <T>Recent commits</T>
            )}
          </h3>

          {historyQuery.error && !historyQuery.data ? (
            <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
              <p className="text-xs text-destructive-foreground">{historyQuery.error}</p>
              <Button size="xs" variant="outline" onClick={() => historyQuery.refresh()}>
                <T>Retry</T>
              </Button>
            </div>
          ) : historyQuery.isPending ? (
            <p className="text-xs text-muted-foreground">
              <T>Loading history…</T>
            </p>
          ) : commits.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No commits found for this section yet.</T>
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-border/60 rounded-lg border border-border/60">
              {commits.map((commit) => (
                <li key={commit.sha} className="flex flex-col gap-1 px-3 py-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium text-foreground">{commit.subject}</span>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {commit.shortSha}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                    <GitCommitHorizontalIcon className="size-3 shrink-0" />
                    <span className="truncate">{commit.author}</span>
                    <span>·</span>
                    <RelativeTime timestamp={commit.date} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

function ProposalThreadTab({
  thread,
  selected,
  onSelect,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const model = useThreadModelLabel(thread);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected
          ? "border-border bg-accent text-accent-foreground"
          : "border-transparent bg-muted/40 text-muted-foreground hover:text-foreground",
      )}
    >
      <SakubanThreadDot thread={thread} />
      <span className="truncate">{model}</span>
    </button>
  );
}

export function SakubanProposalsPanel({
  environmentId,
  section,
  threads,
  selectedThreadId,
  onSelectThread,
  currentFiles,
  onApplied,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly section: Section | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedThreadId: ThreadId | null;
  readonly onSelectThread: (threadId: ThreadId) => void;
  readonly currentFiles: ReadonlyArray<SpecFileData>;
  readonly onApplied?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const activeThread =
    (selectedThreadId !== null ? threads.find((t) => t.id === selectedThreadId) : undefined) ??
    threads[0] ??
    null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="truncate text-sm font-semibold text-foreground">
            <T>Spec proposals</T>
          </h2>
          {section ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="truncate">{section.title}</span>
            </div>
          ) : null}
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {threads.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {threads.map((thread) => (
              <ProposalThreadTab
                key={thread.id}
                thread={thread}
                selected={thread.id === activeThread?.id}
                onSelect={() => onSelectThread(thread.id)}
              />
            ))}
          </div>
        ) : null}

        {activeThread ? (
          <SakubanProposalReview
            key={`${environmentId}:${activeThread.id}`}
            thread={activeThread}
            currentFiles={currentFiles}
            onApplied={onApplied ?? (() => {})}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>No linked threads with spec proposals.</T>
          </p>
        )}
      </div>
    </div>
  );
}

const SPEC_CHANGE_ROLE_LABELS = {
  target: msg({ context: "spec change role: the target section of the run" })`Target`,
  lineage: msg({ context: "spec change role: an ancestor section of the target" })`Lineage`,
  preamble: msg({ context: "spec change role: the chapter preamble" })`Preamble`,
  reference: msg({ context: "spec change role: a referenced section" })`Reference`,
  pinned: msg({ context: "spec change role: a pinned spec file" })`Pinned`,
} as const;

const SPEC_CHANGE_KIND_LABELS = {
  modified: msg({ context: "spec change kind: the section text changed" })`Changed`,
  added: msg({ context: "spec change kind: the section was added" })`Added`,
  removed: msg({ context: "spec change kind: the section was removed" })`Removed`,
} as const;

const SPEC_CHANGE_KIND_VARIANT = {
  modified: "warning",
  added: "success",
  removed: "error",
} as const;

export function SakubanSpecChangePanel({
  environmentId,
  projectId,
  thread,
  specRevisionKey,
  canLaunch,
  onOpenThread,
  onSelectSection,
  onRerunSection,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly thread: EnvironmentThreadShell;
  readonly specRevisionKey: string;
  readonly canLaunch: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSelectSection: (sectionRef: string) => void;
  readonly onRerunSection: (sectionRef: string, scope: RunScope) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const model = useThreadModelLabel(thread);
  const diffQuery = useEnvironmentQuery(
    revisionedQuery(
      sakubanEnvironment.threadSpecDiffQuery({
        environmentId,
        input: { projectId, threadId: thread.id },
      }),
      specRevisionKey,
    ),
  );

  const data = diffQuery.data;
  const originSectionRef = data?.sectionRef ?? thread.specOrigin?.sectionRef ?? null;
  const sectionLabel = thread.specOrigin?.sectionTitle ?? originSectionRef;
  const scope = data?.scope ?? thread.specOrigin?.scope ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="truncate text-sm font-semibold text-foreground">
            <T>Spec changes</T>
          </h2>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate font-medium text-foreground">{model}</span>
            {sectionLabel ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{sectionLabel}</span>
              </>
            ) : null}
            {scope ? (
              <Badge size="sm" variant="secondary">
                {scope === "chain" ? (
                  <T context="spec run scope: section and descendants">Chain</T>
                ) : (
                  <T context="spec run scope: single section">Slice</T>
                )}
              </Badge>
            ) : null}
          </div>
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {diffQuery.error && !data ? (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
            <p className="text-xs text-destructive-foreground">{diffQuery.error}</p>
            <Button size="xs" variant="outline" onClick={() => diffQuery.refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        ) : diffQuery.isPending && !data ? (
          <p className="text-xs text-muted-foreground">
            <T>Loading spec changes…</T>
          </p>
        ) : data && !data.baselineAvailable ? (
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            <T>The spec snapshot from when this run started is no longer available.</T>
          </div>
        ) : data ? (
          <>
            {data.targetMissing ? (
              <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
                <T>The target section was removed or renamed since this run started.</T>
              </div>
            ) : null}

            {data.changes.length === 0 ? (
              !data.targetMissing ? (
                <p className="text-xs text-muted-foreground">
                  <T>No text differences found against the launch snapshot.</T>
                </p>
              ) : null
            ) : (
              <div className="flex flex-col gap-3">
                {data.changes.map((change) => {
                  const canJump = change.kind !== "removed" && change.ref.includes("#");
                  return (
                    <div
                      key={`${change.role}:${change.ref}`}
                      className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {canJump ? (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onSelectSection(change.ref);
                            }}
                            className="min-w-0 truncate text-left text-xs font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            {change.title}
                          </button>
                        ) : (
                          <span className="min-w-0 truncate text-xs font-medium text-foreground">
                            {change.title}
                          </span>
                        )}
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Badge size="sm" variant="outline">
                            {m(SPEC_CHANGE_ROLE_LABELS[change.role])}
                          </Badge>
                          <Badge size="sm" variant={SPEC_CHANGE_KIND_VARIANT[change.kind]}>
                            {m(SPEC_CHANGE_KIND_LABELS[change.kind])}
                          </Badge>
                        </div>
                      </div>
                      <DiffPreview
                        before={change.beforeText ?? ""}
                        after={change.afterText ?? ""}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border/60 px-4 py-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            onClose();
            onOpenThread(thread.id);
          }}
        >
          <T>Open thread</T>
        </Button>
        {canLaunch &&
        data !== null &&
        data !== undefined &&
        !data.targetMissing &&
        originSectionRef !== null ? (
          <Button
            size="sm"
            onClick={() => {
              onRerunSection(originSectionRef, scope ?? "slice");
            }}
          >
            <T>Run updated section</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
