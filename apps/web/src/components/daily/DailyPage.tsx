import { useGT } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  NewspaperIcon,
  PresentationIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";

import { cn } from "../../lib/utils";
import type { SprintProject } from "../sidebar/mySprint.logic";
import { useAppPageNavigation } from "../sidebar/useAppPageNavigation";
import { FocusPageEmpty, FocusPageShell } from "../sprint/FocusPageShell";
import { useFocusPageProject } from "../sprint/useFocusPageProject";
import { Button } from "../ui/button";
import { standupText, type DailyPageSearch } from "./dailySummary.logic";
import { DailyDocument, DailySetupNote, readableTime, useBucketHeadings } from "./DailyDocument";
import { useDailySummary } from "./useDailySummary";

/**
 * The Daily page: the saved daily update as a document, Done, In progress, New and Blocked, with
 * earlier days beside it. Standup is its presentation mode: the update alone, set large.
 */
export function DailyPage({ search }: { search: DailyPageSearch }) {
  const gt = useGT();
  const project = useFocusPageProject(search);
  if (project === null) {
    return (
      <FocusPageShell area="daily" title={gt`Daily`} projectTitle={null} width="wide">
        <FocusPageEmpty
          icon={NewspaperIcon}
          title={gt`No Azure DevOps project`}
          description={gt`Open a thread in a project on Azure DevOps to see its daily update.`}
        />
      </FocusPageShell>
    );
  }
  return (
    <DailyPageBody
      key={`${project.environmentId}:${project.projectId}`}
      project={project}
      date={search.date ?? null}
      standup={search.standup === true}
    />
  );
}

function DailyPageBody({
  project,
  date,
  standup,
}: {
  project: SprintProject;
  date: string | null;
  standup: boolean;
}) {
  const gt = useGT();
  const pages = useAppPageNavigation();
  const headings = useBucketHeadings();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { data, error, summary, daily, openItem } = useDailySummary(project, date);
  const show = (next: { readonly date?: string | null; readonly standup?: boolean }) =>
    pages.openDaily(project, {
      date: next.date === undefined ? date : next.date,
      standup: next.standup ?? standup,
    });
  const leaveStandup = useEffectEvent(() => show({ standup: false }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape leaves standup mode wherever focus is, as it closed the standup dialog this replaces
  useEffect(() => {
    if (!standup) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      leaveStandup();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [standup]);

  const actions = (
    <>
      <Button
        size="sm"
        variant="outline"
        aria-busy={daily.busy || undefined}
        disabled={daily.busy}
        onClick={() => void daily.refresh()}
      >
        <RefreshCwIcon aria-hidden />
        {gt`Refresh`}
      </Button>
      <Button
        size="sm"
        variant={standup ? "secondary" : "outline"}
        aria-pressed={standup}
        disabled={summary === null}
        onClick={() => show({ standup: !standup })}
      >
        <PresentationIcon aria-hidden />
        {gt`Standup`}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={summary === null}
        onClick={() =>
          summary === null ? undefined : copyToClipboard(standupText(summary, headings), undefined)
        }
      >
        {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        {isCopied ? gt`Copied` : gt`Copy`}
      </Button>
    </>
  );

  const shell = (children: ReactNode) => (
    <FocusPageShell
      area="daily"
      title={gt`Daily`}
      projectTitle={project.title}
      actions={actions}
      width={standup ? "readable" : "expanded"}
    >
      {children}
    </FocusPageShell>
  );

  if (data?.setup != null) {
    return shell(
      <FocusPageEmpty
        icon={FileTextIcon}
        title={gt`Set up the daily-update skill`}
        description={<DailySetupNote setup={data.setup} />}
      />,
    );
  }

  const days = data?.dates ?? [];
  const body =
    error !== null && data === null ? (
      <FocusPageEmpty icon={TriangleAlertIcon} title={gt`The saved updates could not be read.`} />
    ) : data === null ? (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`Reading saved updates…`}
      </p>
    ) : summary === null ? (
      <FocusPageEmpty
        icon={NewspaperIcon}
        title={
          date === null ? gt`No daily update saved yet` : gt`No update was saved for ${{ date }}`
        }
        description={date === null ? gt`Refresh to write today's.` : undefined}
      />
    ) : (
      <article aria-label={summary.title ?? gt`Daily update`} className="flex flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h2 className={cn("m-0 font-semibold", standup ? "text-3xl" : "text-2xl")}>
            {summary.title ?? gt`Daily update`}
          </h2>
          {summary.generatedAt !== null || (summary.date ?? date) !== null ? (
            <p className="m-0 text-sm text-muted-foreground">
              {summary.generatedAt !== null
                ? gt`Generated ${{ when: readableTime(summary.generatedAt) }}`
                : gt`Saved for ${{ day: summary.date ?? date }}`}
            </p>
          ) : null}
        </header>
        <DailyDocument
          summary={summary}
          size={standup ? "standup" : "page"}
          onOpenItem={openItem}
        />
        {standup ? (
          <p className="m-0 text-xs text-muted-foreground">{gt`Press Escape to leave standup.`}</p>
        ) : null}
      </article>
    );

  if (standup || days.length === 0) return shell(body);
  return shell(
    <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_12rem]">
      <div className="min-w-0">{body}</div>
      <nav aria-label={gt`Earlier days`} className="flex flex-col gap-1 md:border-l md:pl-4">
        <h2 className="m-0 mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {gt`Earlier days`}
        </h2>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {[null, ...days].map((day) => (
            <li key={day ?? "latest"}>
              <button
                type="button"
                aria-current={day === date ? "page" : undefined}
                onClick={() => show({ date: day })}
                className="w-full rounded-md px-2 py-1 text-left text-sm tabular-nums hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent aria-[current=page]:font-medium"
              >
                {day ?? gt`Latest`}
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </div>,
  );
}
