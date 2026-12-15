import type { ReactNode } from "react";
import { msg, T, useMessages, Var } from "gt-react";

import { formatRelativeTimeLabel } from "../../../timestampFormat";
import type { FactoryStatus } from "../../types";
import { openPullRequests } from "./data";
import { NotCollected, RED, RED_BORDER, Stale, SubHead } from "./parts";

const iso = (at: number) => new Date(at).toISOString();

const findPr = (status: FactoryStatus, project: string, number: number) =>
  status.projects
    .find(({ key }) => key === project)
    ?.pullRequests.find((pr) => pr.number === number);

export function Queue({ status, now }: { readonly status: FactoryStatus; readonly now: number }) {
  const queue = status.mergeQueue;
  return (
    <>
      <SubHead id="prs-queue">
        <T>The Integrator's merge queue</T>
        <Stale at={status.capturedAt} now={now} />
      </SubHead>
      {queue === undefined ? (
        <p className="mt-2 text-sm">
          <NotCollected />
        </p>
      ) : (
        <>
          {queue.state === "stopped" ? (
            <div className={`mt-3 border-2 ${RED_BORDER} p-3 ${RED}`} role="status">
              <p className="font-medium">
                <T>Main is red. The queue is stopped and nothing merges until it is green.</T>
              </p>
              <p className="mt-1 text-sm">
                {queue.stoppedBecause === null ? <NotCollected /> : queue.stoppedBecause}
              </p>
            </div>
          ) : (
            <p className="mt-2 text-sm">
              <T>The queue is moving.</T>
            </p>
          )}
          {queue.entries.length === 0 ? (
            <p className="mt-2 text-sm">
              <T>Nothing is waiting to merge.</T>
            </p>
          ) : (
            <ol className="mt-2">
              {queue.entries.map(({ project, number }, index) => {
                const pr = findPr(status, project, number);
                return (
                  <li
                    key={`${project}#${number}`}
                    className="flex gap-3 border-b border-arch-forest/25 py-2 text-sm"
                  >
                    <span className="w-6 shrink-0 text-right font-medium tabular-nums">
                      {index + 1}.
                    </span>
                    <span className="min-w-0 flex-1 wrap-break-word">
                      <span className="font-medium tabular-nums">#{number}</span>{" "}
                      {pr?.title ?? null}
                      <span className="block text-arch-forest/75">{project}</span>
                    </span>
                    {pr?.touchesSpine === true ? (
                      <span className="arch-label h-fit shrink-0 border border-arch-gold px-1.5 text-arch-gold">
                        <T>Touches the spine</T>
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}
    </>
  );
}

const MIGRATION_STEPS = [
  { id: "backedUpAt", label: msg("Backup taken") },
  { id: "appliedAt", label: msg("Applied") },
  { id: "verifiedAt", label: msg("Verified") },
] as const;

export function Migrations({
  status,
  now,
}: {
  readonly status: FactoryStatus;
  readonly now: number;
}) {
  const m = useMessages();
  const rows = status.migrations;
  return (
    <>
      <SubHead id="prs-migrations">
        <T>Migrations</T>
      </SubHead>
      {rows === undefined ? (
        <p className="mt-2 text-sm">
          <NotCollected />
        </p>
      ) : rows.length === 0 ? (
        <p className="mt-2 text-sm">
          <T>No migrations are on record.</T>
        </p>
      ) : (
        <ul>
          {rows.map((row) => (
            <li key={`${row.project}/${row.name}`} className="border-b border-arch-forest/25 py-3">
              <p className="text-sm wrap-break-word">
                <span className="font-medium">{row.name}</span>{" "}
                <span className="text-arch-forest/75">{row.project}</span>
              </p>
              <dl className="mt-1 grid grid-cols-3 gap-x-3 text-sm">
                {MIGRATION_STEPS.map(({ id, label }) => {
                  const at = row[id];
                  return (
                    <div key={id}>
                      <dt className="arch-label text-arch-gold">{m(label)}</dt>
                      <dd className="tabular-nums">
                        {at === null ? (
                          <T>Not yet</T>
                        ) : (
                          <time dateTime={iso(at)}>{formatRelativeTimeLabel(iso(at), now, m)}</time>
                        )}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const CI_WORDS = {
  passing: msg("Passing"),
  failing: msg("Failing"),
  pending: msg("Running"),
  none: msg("None, this repo has no CI"),
};
const CHECK_WORDS = { pass: msg("Pass"), fail: msg("Fail"), pending: msg("Running") };
const RUNNER_WORDS = { online: msg("Online"), busy: msg("Busy"), offline: msg("Offline") };

export function Ci({ status, now }: { readonly status: FactoryStatus; readonly now: number }) {
  const m = useMessages();
  const { runner } = status;
  const open = status.projects.flatMap((project) =>
    openPullRequests(project).map((pr) => ({ project, pr })),
  );
  return (
    <>
      <SubHead id="prs-ci">
        <T>CI and local checks</T>
      </SubHead>
      <p className="mt-2 text-sm">
        <span className="arch-label text-arch-gold">
          <T>Studio runner</T>
        </span>{" "}
        {runner === undefined ? (
          <NotCollected />
        ) : (
          <>
            <span className={runner.state === "offline" ? `font-medium ${RED}` : "font-medium"}>
              {m(RUNNER_WORDS[runner.state])}
            </span>
            <span className="text-arch-forest/75">
              {" "}
              <T>
                checked <Var>{formatRelativeTimeLabel(iso(runner.checkedAt), now, m)}</Var>
              </T>
            </span>
            <Stale at={runner.checkedAt} now={now} />
          </>
        )}
      </p>
      {open.length === 0 ? (
        <p className="mt-2 text-sm">
          <T>No open pull requests to check.</T>
        </p>
      ) : (
        <ul>
          {open.map(({ project, pr }) => (
            <li
              key={`${project.key}#${pr.number}`}
              className="border-b border-arch-forest/25 py-2 text-sm"
            >
              <span className="font-medium tabular-nums">#{pr.number}</span> {pr.title}
              <span className="block text-arch-forest/75">{project.name}</span>
              <dl className="mt-1 grid grid-cols-2 gap-x-3">
                <CheckCell
                  label={<T>CI</T>}
                  value={pr.ci === undefined ? null : m(CI_WORDS[pr.ci])}
                  bad={pr.ci === "failing"}
                />
                <CheckCell
                  label={<T>Local check</T>}
                  value={pr.localCheck === undefined ? null : m(CHECK_WORDS[pr.localCheck])}
                  bad={pr.localCheck === "fail"}
                />
              </dl>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function CheckCell({
  label,
  value,
  bad,
}: {
  readonly label: ReactNode;
  readonly value: string | null;
  readonly bad: boolean;
}) {
  return (
    <div>
      <dt className="arch-label text-arch-gold">{label}</dt>
      <dd className={bad ? `font-medium ${RED}` : ""}>{value ?? <NotCollected />}</dd>
    </div>
  );
}
