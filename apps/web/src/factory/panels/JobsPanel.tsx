import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import type { FactoryStatus } from "../types";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";

const STALE_AFTER_MS = 10 * 60_000;
type Worker = FactoryStatus["workers"][number];

type JobStage = "queued" | "building" | "in-review" | "needs-you" | "merged";

export const jobStageLabel = (worker: Worker): JobStage => {
  switch (worker.stage) {
    case "building":
      return "building";
    case "in-review":
      return "in-review";
    case "needs-you":
    case "failed":
    case "stopped":
      return "needs-you";
    case "unknown":
      return "queued";
    case "done":
      return "merged";
    default:
      return "queued";
  }
};

export const isWorkingNow = (worker: Worker) =>
  worker.stage === "building" && worker.liveness === "live" && worker.flag !== "stalled";

export const filterJobsByProject = (workers: ReadonlyArray<Worker>, project: string) =>
  project === "all" ? workers : workers.filter((worker) => worker.project === project);

export const getWorkingNowCount = (workers: ReadonlyArray<Worker>) =>
  workers.filter(isWorkingNow).length;

export const getJobSourceState = (
  source: FactoryStatus["sources"]["workers"],
  capturedAt: number,
  now: number,
) => (!source.ok ? "failed" : now - capturedAt > STALE_AFTER_MS ? "stale" : "ready");

const projectName = (status: FactoryStatus, key: string | null) => {
  if (key === null) return null;
  return status.projects.find((project) => project.key === key)?.name ?? key;
};

const runLabel = (status: FactoryStatus, worker: Worker, gt: GT) => {
  if (worker.runKey === undefined) return null;
  const run = status.runs.find((row) => row.key === worker.runKey);
  if (run?.wave !== null && run !== undefined) return gt`Wave ${run.wave}`;
  if (run !== undefined) return run.objective;
  return null;
};

type GT = ReturnType<typeof useGT>;

const ageLabel = (worker: Worker, now: number, gt: GT) => {
  const at = worker.updatedAt ?? worker.startedAt;
  if (at === undefined) return null;
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return gt`Less than 1 min`;
  if (minutes < 60) return gt`${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return gt`${hours} hr`;
  return gt`${Math.floor(hours / 24)} days`;
};

export function JobsPanel({ status, now }: PanelProps) {
  const gt = useGT();
  const [project, setProject] = useState("all");
  const workers = filterJobsByProject(status.workers, project);
  const workingNow = getWorkingNowCount(workers);
  const projects = status.projects
    .filter((row) => status.workers.some((worker) => worker.project === row.key))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const sourceState = getJobSourceState(status.sources.workers, status.capturedAt, now);
  const workersCapped = status.omitted.workers > 0;
  const stageLabels: Record<JobStage, string> = {
    queued: gt`Queued`,
    building: gt`Building`,
    "in-review": gt`In review`,
    "needs-you": gt`Needs you`,
    merged: gt`Merged`,
  };

  if (isNotRead(status)) {
    return (
      <Section id="jobs" label={<T>Jobs</T>}>
        <EmptyNote>
          <T>No jobs yet. Jobs appear here when the Foreman delegates work.</T>
        </EmptyNote>
      </Section>
    );
  }

  return (
    <Section id="jobs" label={<T>Jobs</T>}>
      <div className="mt-3 flex min-h-11 flex-wrap items-end justify-between gap-3">
        <div className="min-w-44">
          <Select
            value={project}
            onValueChange={(next) => {
              if (next !== null) setProject(next);
            }}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-h-11"
              aria-label={gt`Filter jobs by project`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="all" hideIndicator>
                <T>All projects</T>
              </SelectItem>
              {projects.map((row) => (
                <SelectItem key={row.key} value={row.key} hideIndicator>
                  {row.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <p className="min-h-11 content-center arch-label text-sm text-arch-forest">
          <T>Working now</T>{" "}
          <span className="ml-1 font-arch-display text-2xl text-arch-gold">
            <Var>{workingNow}</Var>
          </span>
        </p>
      </div>

      {sourceState === "failed" ? (
        <p className="mt-4 border-l-2 border-arch-gold pl-3 text-sm">
          <T>Jobs could not be read</T>
        </p>
      ) : sourceState === "stale" ? (
        <p className="mt-4 border-l-2 border-arch-gold pl-3 text-sm">
          <T>This jobs reading is out of date</T>
        </p>
      ) : null}

      {workersCapped ? (
        <p className="mt-3 text-sm text-arch-forest/75">
          <T>Rows omitted</T>: <Var>{status.omitted.workers}</Var>
        </p>
      ) : null}

      {workers.length === 0 ? (
        <p className="mt-5 text-sm text-arch-forest/75">
          <T>No jobs in this view</T>
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">
              <T>Job status table</T>
            </caption>
            <thead>
              <tr className="border-b border-arch-gold/60 arch-label text-xs text-arch-gold">
                <th scope="col" className="py-2 pr-3 font-medium">
                  <T>Job</T>
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  <T>Worker</T>
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  <T>Model</T>
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  <T>State</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {workers.map((worker) => {
                const stage = jobStageLabel(worker);
                const age = ageLabel(worker, now, gt);
                const run = runLabel(status, worker, gt);
                const projectNameValue = projectName(status, worker.project);
                const worktree = worker.worktree ?? worker.branch;
                const flag = worker.flag;
                return (
                  <tr key={worker.key} className="border-b border-arch-gold/30 align-top">
                    <td className="min-w-44 py-3 pr-3">
                      <p className="font-medium">{projectNameValue ?? <T>Not collected yet</T>}</p>
                      <p className="mt-1 text-xs text-arch-forest/75">
                        {run ?? <T>Not collected yet</T>}
                      </p>
                      <p className="mt-1 text-xs text-arch-forest/75">
                        {worker.seat ?? <T>Not collected yet</T>}
                      </p>
                    </td>
                    <td className="min-w-36 px-3 py-3">
                      <p>{worker.crew ?? <T>Not collected yet</T>}</p>
                      <p className="mt-1 text-xs text-arch-forest/75">
                        {worktree ?? <T>Not collected yet</T>}
                      </p>
                    </td>
                    <td className="min-w-40 px-3 py-3 font-mono text-xs">
                      {worker.model ?? <T>Not collected yet</T>}
                    </td>
                    <td className="min-w-36 px-3 py-3">
                      <p>{stageLabels[stage]}</p>
                      {age !== null ? (
                        <p className="mt-1 text-xs text-arch-forest/75">{age}</p>
                      ) : (
                        <p className="mt-1 text-xs text-arch-forest/75">
                          <T>Not collected yet</T>
                        </p>
                      )}
                      {worker.lastMessage !== undefined ? (
                        <p className="mt-1 max-w-64 text-xs text-arch-forest/75">
                          {worker.lastMessage}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-arch-forest/75">
                          <T>Not collected yet</T>
                        </p>
                      )}
                      {flag !== null ? (
                        <p className="mt-2 arch-label text-xs text-arch-gold">
                          {flag === "failed"
                            ? gt`Failed`
                            : flag === "exited"
                              ? gt`Exited`
                              : flag === "unverifiable"
                                ? gt`Unverifiable`
                                : gt`Stalled`}
                        </p>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
