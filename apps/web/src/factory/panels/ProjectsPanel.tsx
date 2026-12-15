import { msg, T, useMessages, Var } from "gt-react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";

type Project = PanelProps["status"]["projects"][number];
type Source = Project["source"];

const STALE_AFTER_MS = 10 * 60_000;
const LABEL = "arch-label text-sm text-arch-gold";
const NOTE = "mt-1 text-sm text-arch-forest/75";
const WARNING = "mt-2 border-l-2 border-arch-alert pl-2 text-sm text-arch-alert";
const RUNNING_STAGES: ReadonlySet<PanelProps["status"]["workers"][number]["stage"]> = new Set([
  "building",
  "in-review",
  "needs-you",
]);
const FILE_NAMES = {
  guide: "CLAUDE.md",
  board: "BOARD.md",
  spec: "SPEC.md",
} as const;

const PROBLEMS: Record<NonNullable<Source["errorCategory"]>, string> = {
  "not-installed": msg("Not installed on this Mac"),
  "not-configured": msg("No project list on this Mac"),
  "bad-config": msg("The project list has a mistake"),
  "needs-sign-in": msg("Needs a sign-in"),
  timeout: msg("No answer in time"),
  "too-large": msg("Answer too large to read"),
  "bad-output": msg("Answer could not be understood"),
  failed: msg("Could not be read"),
};

const iso = (at: number) => new Date(at).toISOString();
const isStale = (source: Source, now: number) => now - source.at > STALE_AFTER_MS;
const isCollected = (source: Source, now: number) => source.ok && !isStale(source, now);
const formatDateTime = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const formatMergeDate = (at: number, now: number) =>
  new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  });

const lastMerge = (project: Project) =>
  project.pullRequests
    .flatMap((pull) => (pull.state === "merged" && pull.mergedAt !== null ? [pull.mergedAt] : []))
    .toSorted((a, b) => b - a)[0];

function SourceWarning({
  source,
  now,
  problem,
}: {
  readonly source: Source;
  readonly now: number;
  readonly problem: string;
}) {
  if (!source.ok) {
    return (
      <p role="alert" className={WARNING}>
        <T>
          Failed: <Var>{problem}</Var>
        </T>
      </p>
    );
  }
  if (!isStale(source, now)) return null;
  return (
    <p role="status" className={WARNING}>
      <T>
        Stale reading from <Var>{formatDateTime(source.at)}</Var>
      </T>
    </p>
  );
}

function ProjectHealth({
  project,
  now,
  problem,
}: {
  readonly project: Project;
  readonly now: number;
  readonly problem: string;
}) {
  return (
    <div className="mt-3">
      <h4 className={LABEL}>
        <T>Health</T>
      </h4>
      <p className="mt-1 text-sm">
        {project.source.ok ? <T>Read succeeded</T> : <T>Read failed</T>}
      </p>
      <p className={NOTE}>
        <time dateTime={iso(project.source.at)} className="tabular-nums">
          <T>
            Read <Var>{formatDateTime(project.source.at)}</Var>
          </T>
        </time>
      </p>
      <SourceWarning source={project.source} now={now} problem={problem} />
    </div>
  );
}

function ProjectFiles({ project }: { readonly project: Project }) {
  const headingId = `${project.key}-files-heading`;
  return (
    <div className="mt-4">
      <h4 id={headingId} className={LABEL}>
        <T>Files</T>
      </h4>
      <ul aria-labelledby={headingId} className="mt-1 text-sm">
        {project.files === undefined ? (
          <li className="border-b border-arch-forest/15 py-2 text-arch-forest/75">
            <T>Not collected yet</T>
          </li>
        ) : (
          (Object.keys(FILE_NAMES) as Array<keyof typeof FILE_NAMES>).map((key) => {
            const file = project.files?.[key];
            return (
              <li
                key={key}
                className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 border-b border-arch-forest/15 py-2"
              >
                <span>{file?.name ?? FILE_NAMES[key]}</span>
                <span className="text-arch-forest/75">
                  {file?.exists === true ? <T>Present</T> : <T>Not present</T>}
                </span>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}

export function ProjectsPanel({ status, now }: PanelProps) {
  const m = useMessages();
  return (
    <Section id="projects" label={<T>Projects</T>}>
      {isNotRead(status) ? (
        <EmptyNote>
          <T>No projects yet. Each project's health appears here once the project list is read.</T>
        </EmptyNote>
      ) : status.projects.length === 0 ? (
        <p className="mt-3 text-sm text-arch-forest/75">
          <T>Not collected yet</T>
        </p>
      ) : (
        <div className="mt-3 divide-y divide-arch-forest/20">
          {status.projects.map((project) => {
            const openPrs = project.pullRequests.filter((pull) => pull.state === "open").length;
            const running = status.workers.filter(
              (worker) => worker.project === project.key && RUNNING_STAGES.has(worker.stage),
            ).length;
            const mergedAt = lastMerge(project);
            const projectCollected = isCollected(project.source, now);
            const workersCollected = isCollected(status.sources.workers, now);
            const problem = m(PROBLEMS[project.source.errorCategory ?? "failed"]);
            const headingId = `${project.key}-project-heading`;

            return (
              <article key={project.key} aria-labelledby={headingId} className="py-4">
                <h3
                  id={headingId}
                  className="font-arch-display text-xl font-semibold text-arch-forest"
                >
                  {project.name}
                </h3>
                <ProjectHealth project={project} now={now} problem={problem} />
                <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-4 text-sm sm:grid-cols-4">
                  <div className="min-w-0">
                    <dt className={LABEL}>
                      <T>Last merge</T>
                    </dt>
                    <dd className="mt-1 tabular-nums">
                      {!projectCollected || mergedAt === undefined ? (
                        <T>Not collected yet</T>
                      ) : (
                        <time dateTime={iso(mergedAt)} className="block text-arch-forest/75">
                          {formatMergeDate(mergedAt, now)}
                        </time>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className={LABEL}>
                      <T>Open PRs</T>
                    </dt>
                    <dd className="mt-1 tabular-nums">
                      {projectCollected ? openPrs : <T>Not collected yet</T>}
                    </dd>
                    {projectCollected && status.omitted.pullRequests > 0 ? (
                      <p className={NOTE}>
                        <T>Some pull request rows are omitted, so this count may be partial.</T>
                      </p>
                    ) : null}
                  </div>
                  <div className="min-w-0">
                    <dt className={LABEL}>
                      <T>Jobs running</T>
                    </dt>
                    <dd className="mt-1 tabular-nums">
                      {workersCollected ? running : <T>Not collected yet</T>}
                    </dd>
                    <p className={NOTE}>
                      <T>Building, in review and needs you</T>
                    </p>
                    {workersCollected && status.omitted.workers > 0 ? (
                      <p className={NOTE}>
                        <T>Some job rows are omitted, so this count may be partial.</T>
                      </p>
                    ) : null}
                    <SourceWarning
                      source={status.sources.workers}
                      now={now}
                      problem={m(PROBLEMS[status.sources.workers.errorCategory ?? "failed"])}
                    />
                  </div>
                  <div className="min-w-0">
                    <dt className={LABEL}>
                      <T>Known findings</T>
                    </dt>
                    <dd className="mt-1 tabular-nums">
                      {project.knownFindings ?? <T>Not collected yet</T>}
                    </dd>
                  </div>
                </dl>
                <ProjectFiles project={project} />
              </article>
            );
          })}
        </div>
      )}
    </Section>
  );
}
