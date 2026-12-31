import { useAtomValue } from "@effect/atom-react";
import {
  isSpecThreadDrifted,
  splitProposals,
  type SakubanSectionThreads,
} from "@t3tools/client-runtime/sakuban";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SakubanThreadRunTelemetry } from "@t3tools/contracts/sakuban";
import type { Section, SpecFileData, SpecWorkspace } from "@t3tools/shared/sakuban";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, PencilIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { sakubanEnvironment, specEditsAtom, useSakubanThreadTelemetry } from "~/state/sakuban";
import { RelativeTime } from "../RelativeTime";
import { useDeclinedProposals } from "./sakubanProposals";
import { SakubanRunMetrics } from "./SakubanRunTelemetry";
import {
  SakubanThreadDot,
  SakubanThreadStatusLabel,
  useThreadModelLabel,
} from "./SakubanThreadStatus";

const newestFirst = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  threads.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

function ThreadRow({
  thread,
  telemetry,
  showStart,
  specChanged,
  muted = false,
  onOpen,
  onInspectSpecChange,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly telemetry: SakubanThreadRunTelemetry | null;
  /** Tells apart two attempts by the same model. */
  readonly showStart: boolean;
  readonly specChanged: boolean;
  readonly muted?: boolean;
  readonly onOpen: () => void;
  readonly onInspectSpecChange: () => void;
}) {
  const model = useThreadModelLabel(thread);

  if (specChanged) {
    return (
      <div
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-xs hover:bg-accent/50",
          muted && "opacity-70",
        )}
      >
        <button
          type="button"
          onClick={onOpen}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm text-start outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <SakubanThreadDot thread={thread} />
          <span dir="auto" className="max-w-1/2 shrink-0 truncate font-medium text-foreground">
            {model}
          </span>{" "}
          {showStart ? (
            <span className="hidden shrink-0 text-muted-foreground @3xs:inline">
              <RelativeTime timestamp={thread.createdAt} />
            </span>
          ) : null}
          <SakubanRunMetrics thread={thread} telemetry={telemetry} variant="compact" />
        </button>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={onInspectSpecChange}
              className="ms-auto shrink-0 rounded px-1.5 py-0.5 font-medium text-warning-foreground outline-none transition-colors hover:bg-warning/15 hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={<T>View what changed in the spec</T>}
        >
          <T context="the spec was edited after this run started">Spec changed</T>
        </SharedTooltipTrigger>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-start text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        muted && "opacity-70",
      )}
    >
      <SakubanThreadDot thread={thread} />
      <span dir="auto" className="max-w-1/2 shrink-0 truncate font-medium text-foreground">
        {model}
      </span>{" "}
      {showStart ? (
        <span className="hidden shrink-0 text-muted-foreground @3xs:inline">
          <RelativeTime timestamp={thread.createdAt} />
        </span>
      ) : null}
      <SakubanRunMetrics thread={thread} telemetry={telemetry} variant="compact" />
      <span className="ms-auto min-w-0 truncate">
        <SakubanThreadStatusLabel thread={thread} />
      </span>
    </button>
  );
}

export function SakubanCardFooter({
  environmentId,
  projectId,
  section,
  threads,
  workspace,
  files,
  runOpen,
  loadDetails = true,
  onEdit,
  onRun,
  onCompare,
  onOpenThread,
  onOpenProposals,
  onOpenSpecChanges,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly section: Section;
  readonly threads: SakubanSectionThreads | undefined;
  readonly workspace: SpecWorkspace;
  readonly files: ReadonlyArray<SpecFileData>;
  readonly runOpen: boolean;
  readonly loadDetails?: boolean;
  readonly onEdit: () => void;
  readonly onRun: () => void;
  readonly onCompare: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenProposals: (threadId: ThreadId) => void;
  readonly onOpenSpecChanges: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [showSettled, setShowSettled] = useState(false);
  const { declined } = useDeclinedProposals();
  const edits = useAtomValue(specEditsAtom(loadDetails ? (threads?.active ?? []) : []));
  const canWrite = useAtomValue(sakubanEnvironment.writeChapter.permissionAtom(environmentId));
  const canPrepareLaunch = useAtomValue(
    sakubanEnvironment.prepareLaunch.permissionAtom(environmentId),
  );
  const canLaunchThread = useAtomValue(
    sakubanEnvironment.launchThread.permissionAtom(environmentId),
  );
  const canLaunch = canPrepareLaunch && canLaunchThread;

  const attention = new Set(threads?.needsAttention);
  const working = new Set(threads?.working);
  const byRecency = newestFirst(threads?.active ?? []);
  const active = [
    ...byRecency.filter((thread) => attention.has(thread)),
    ...byRecency.filter((thread) => working.has(thread)),
    ...byRecency.filter((thread) => !attention.has(thread) && !working.has(thread)),
  ];
  const settled = newestFirst(threads?.settled ?? []);
  const visible = showSettled ? [...active, ...settled] : active;
  const telemetryById = useSakubanThreadTelemetry(environmentId, projectId, visible, loadDetails);
  const sharesModel = (thread: EnvironmentThreadShell) =>
    visible.some(
      (other) =>
        other.id !== thread.id && other.modelSelection.model === thread.modelSelection.model,
    );

  const proposalsById = new Map(
    edits.map((edit) => [
      edit.threadId,
      splitProposals(edit.files, files, edit.threadId, declined),
    ]),
  );
  const pendingThreads = active.filter(
    (thread) => (proposalsById.get(thread.id)?.pending.length ?? 0) > 0,
  );
  const pendingCount = pendingThreads.reduce(
    (total, thread) => total + (proposalsById.get(thread.id)?.pending.length ?? 0),
    0,
  );
  const reviewNext =
    pendingThreads[0] ??
    active.find((thread) => {
      const split = proposalsById.get(thread.id);
      return (split?.declined.length ?? 0) > 0 || (split?.unlisted.length ?? 0) > 0;
    });

  return (
    <div className="@container flex flex-col gap-1 border-t border-border/60 px-1.5 py-1.5 text-xs">
      {visible.length > 0 ? (
        <ul aria-label={gt`Threads on ${{ title: section.title }}`} className="flex flex-col">
          {visible.map((thread) => (
            <li key={thread.id}>
              <ThreadRow
                thread={thread}
                telemetry={telemetryById.get(thread.id) ?? null}
                showStart={sharesModel(thread)}
                specChanged={
                  !attention.has(thread) &&
                  !working.has(thread) &&
                  isSpecThreadDrifted(thread, workspace)
                }
                muted={threads?.settled.includes(thread) ?? false}
                onOpen={() => onOpenThread(thread.id)}
                onInspectSpecChange={() => onOpenSpecChanges(thread.id)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-0.5">
        <Button
          size="micro"
          variant="ghost-muted"
          aria-keyshortcuts="Enter"
          disabled={!canWrite}
          onClick={onEdit}
        >
          <PencilIcon />
          <T context="verb, edit the section's text">Edit</T>
          <Kbd aria-hidden>↵</Kbd>
        </Button>
        <Button
          size="micro"
          variant="ghost-muted"
          aria-expanded={runOpen}
          aria-keyshortcuts="R"
          disabled={!canLaunch}
          onClick={onRun}
        >
          <PlayIcon />
          <T context="verb, start agents on this spec section">Run</T>
          <Kbd aria-hidden>R</Kbd>
        </Button>
        {settled.length > 0 ? (
          <Button
            size="micro"
            variant="ghost-muted"
            aria-expanded={showSettled}
            onClick={() => setShowSettled(!showSettled)}
          >
            {showSettled ? <ChevronDownIcon /> : <ChevronRightIcon className="rtl:rotate-180" />}
            <T context="number of settled threads">
              <Var>{settled.length}</Var> settled
            </T>
          </Button>
        ) : null}
        {(threads?.all.length ?? 0) >= 2 ? (
          <Button size="micro" variant="ghost-muted" onClick={onCompare}>
            <T context="verb, compare the attempts on this section">Compare</T>
          </Button>
        ) : null}
        {reviewNext === undefined ? null : (
          <Button size="micro" variant="ghost-muted" onClick={() => onOpenProposals(reviewNext.id)}>
            <T context="spec edits agents propose">Proposals</T>
            {pendingCount > 0 ? (
              <>
                {" "}
                <span className="tabular-nums">{pendingCount}</span>
              </>
            ) : null}
          </Button>
        )}
      </div>
    </div>
  );
}
