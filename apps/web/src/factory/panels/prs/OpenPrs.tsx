import { msg, T, useGT, useMessages, Var } from "gt-react";

import { formatRelativeTimeLabel } from "../../../timestampFormat";
import type { FactoryStatus } from "../../types";
import { openPullRequests, pullRequestUrl, type PullRequest, unreadable } from "./data";
import { ACTION, NotCollected, RED, Stale, SubHead } from "./parts";

type Gates = NonNullable<PullRequest["gates"]>;

const WORDS = {
  pass: msg("Pass"),
  fail: msg("Fail"),
  block: msg("Block"),
  pending: msg("Waiting"),
  "not-needed": msg("Not a screen"),
};

const GATES = [
  { id: "verdict", label: msg("Verdict") },
  { id: "security", label: msg("Security") },
  { id: "design", label: msg("Design") },
  { id: "qa", label: msg("QA") },
] as const;

const iso = (at: number) => new Date(at).toISOString();

export function OpenPrs({ status, now }: { readonly status: FactoryStatus; readonly now: number }) {
  const m = useMessages();
  const gt = useGT();
  return (
    <>
      <SubHead id="prs-open">
        <T>Open pull requests</T>
      </SubHead>
      {status.omitted.pullRequests > 0 ? (
        <p className="mt-2 text-sm">
          <T>
            <Var>{status.omitted.pullRequests}</Var> pull requests were left out of this reading to
            keep it small.
          </T>
        </p>
      ) : null}
      {status.projects.length === 0 ? (
        <p className="mt-2 text-sm">
          <T>No projects are listed on this Mac.</T>
        </p>
      ) : null}
      {status.projects.map((project) => {
        const open = openPullRequests(project);
        const failed = unreadable(status, project);
        return (
          <div key={project.key} className="mt-4">
            <h4 className="font-arch-display text-xl font-semibold">
              {project.name}
              <Stale at={project.source.at} now={now} />
            </h4>
            {failed ? (
              <p className={`mt-1 text-sm font-medium ${RED}`}>
                <T>Its pull requests could not be read, so this list may be missing some.</T>
              </p>
            ) : null}
            {open.length === 0 ? (
              <p className="mt-1 text-sm">
                {failed ? <NotCollected /> : <T>No open pull requests.</T>}
              </p>
            ) : (
              <ol className="mt-1">
                {open.map((pr) => {
                  const url = pullRequestUrl(project.repo, pr.number);
                  return (
                    <li key={pr.number} className="border-b border-arch-forest/25 py-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                        <span className="font-medium tabular-nums">
                          {url ? (
                            <a
                              href={url}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={gt`Pull request ${pr.number}, opens in a new tab`}
                              className={ACTION}
                            >
                              #{pr.number}
                            </a>
                          ) : (
                            <>#{pr.number}</>
                          )}{" "}
                          {pr.title}
                        </span>
                        <time
                          dateTime={iso(pr.createdAt)}
                          className="text-sm text-arch-forest/75 tabular-nums"
                        >
                          <T>
                            opened <Var>{formatRelativeTimeLabel(iso(pr.createdAt), now, m)}</Var>
                          </T>
                        </time>
                      </div>
                      <p className="text-sm text-arch-forest/75">
                        {pr.draft ? <T>Draft. </T> : null}
                        {pr.wave === null ? (
                          <T>No wave</T>
                        ) : (
                          <T>
                            Wave <Var>{pr.wave}</Var>
                          </T>
                        )}
                      </p>
                      <GateList gates={pr.gates} />
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        );
      })}
    </>
  );
}

function GateList({ gates }: { readonly gates: PullRequest["gates"] }) {
  const m = useMessages();
  if (gates === undefined) {
    return (
      <p className="mt-1 text-sm">
        <NotCollected />
      </p>
    );
  }
  return (
    <dl className="mt-1 grid grid-cols-2 gap-x-6 text-sm sm:grid-cols-4">
      {GATES.map(({ id, label }) => {
        const word = gates[id as keyof Gates] as keyof typeof WORDS;
        return (
          <div key={id} className="flex justify-between gap-2 sm:block">
            <dt className="arch-label text-arch-gold">{m(label)}</dt>
            <dd className={word === "fail" || word === "block" ? `font-medium ${RED}` : ""}>
              {m(WORDS[word])}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
