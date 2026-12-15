import { T } from "gt-react";
import type { ReactNode } from "react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";
import { gateRows, reviewerLoad, type GatePull, type GateRow } from "./gates/derive";
import { Stamp } from "./gates/Stamp";

// Theme error tokens turn light red in a dark app theme and fail AA on cream; this warning stays fixed.
// oxlint-disable-next-line shadcn/no-raw-colors -- fixed dark red text on cream, never a theme token
const SAME_FAMILY = "mt-1 border-l-2 border-red-800 pl-2 text-sm font-semibold text-red-800";

const NOT_COLLECTED = <T>Not collected yet</T>;

function stamps(pull: GatePull): ReadonlyArray<ReactNode> | null {
  const gates = pull.gates;
  if (!gates) return null;
  const pending = <T>PENDING</T>;
  const na = <T>NA</T>;
  return [
    gates.verdict === "pass" ? (
      <Stamp key="v" gate={<T>VERDICT</T>} word={<T>PASS</T>} tone="mark" />
    ) : gates.verdict === "fail" ? (
      <Stamp key="v" gate={<T>VERDICT</T>} word={<T>FAIL</T>} tone="fail" />
    ) : (
      <Stamp key="v" gate={<T>VERDICT</T>} word={pending} tone="quiet" />
    ),
    gates.security === "pass" ? (
      <Stamp key="s" gate={<T>SECURITY</T>} word={<T>PASS</T>} tone="mark" />
    ) : gates.security === "block" ? (
      <Stamp key="s" gate={<T>SECURITY</T>} word={<T>BLOCK</T>} tone="fail" />
    ) : (
      <Stamp key="s" gate={<T>SECURITY</T>} word={pending} tone="quiet" />
    ),
    gates.design === "pass" ? (
      <Stamp key="d" gate={<T>DESIGN</T>} word={<T>PASS</T>} tone="mark" />
    ) : gates.design === "fail" ? (
      <Stamp key="d" gate={<T>DESIGN</T>} word={<T>FAIL</T>} tone="fail" />
    ) : gates.design === "not-needed" ? (
      <Stamp key="d" gate={<T>DESIGN</T>} word={na} tone="quiet" />
    ) : (
      <Stamp key="d" gate={<T>DESIGN</T>} word={pending} tone="quiet" />
    ),
    gates.qa === "pass" ? (
      <Stamp key="q" gate={<T>QA</T>} word={<T>PASS</T>} tone="mark" />
    ) : gates.qa === "fail" ? (
      <Stamp key="q" gate={<T>QA</T>} word={<T>FAIL</T>} tone="fail" />
    ) : (
      <Stamp key="q" gate={<T>QA</T>} word={pending} tone="quiet" />
    ),
  ];
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

function Entry({ row }: { readonly row: GateRow }) {
  const { pull } = row;
  const marks = stamps(pull);
  return (
    <li className="border-b border-arch-forest/20 py-3 sm:grid sm:grid-cols-[1fr_auto] sm:gap-x-6">
      <div className="min-w-0">
        <p className="font-arch-display text-lg leading-snug text-arch-forest">
          <span className="font-arch-body text-sm tabular-nums">#{pull.number}</span> {pull.title}
        </p>
        <p className="arch-label mt-0.5 text-sm text-arch-forest/75">
          {row.project} {pull.state === "open" ? <T>open</T> : <T>merged</T>}
        </p>
        <p className="mt-1 text-sm text-arch-forest">
          <T>Built by</T> {pull.builderFamily ?? NOT_COLLECTED} <T>reviewed by</T>{" "}
          {pull.reviewerFamily ?? NOT_COLLECTED}
        </p>
        {row.sameFamily ? (
          <p className={SAME_FAMILY}>
            <T>Same family review</T>
          </p>
        ) : null}
      </div>
      <div className="mt-2 sm:mt-0 sm:text-right">
        {marks ? (
          <ul className="flex flex-wrap gap-2 sm:justify-end">{marks}</ul>
        ) : (
          <p className="text-sm text-arch-forest/75">
            <T>Gates:</T> {NOT_COLLECTED}
          </p>
        )}
        <p className="mt-1 text-sm tabular-nums text-arch-forest/75">
          <time dateTime={new Date(pull.mergedAt ?? pull.createdAt).toISOString()}>
            {day(pull.mergedAt ?? pull.createdAt)}
          </time>
        </p>
      </div>
    </li>
  );
}

export function GatesPanel({ status }: PanelProps) {
  const rows = gateRows(status);
  const loads = reviewerLoad(status);
  const sourceDown = !status.sources.pullRequests.ok;
  if (isNotRead(status)) {
    return (
      <Section id="gates" label={<T>Reviews and gates</T>}>
        <EmptyNote>
          <T>
            No reviews yet. Reviewer queues and each pull request's gate verdicts appear here once a
            pull request is open.
          </T>
        </EmptyNote>
      </Section>
    );
  }
  return (
    <Section id="gates" label={<T>Reviews and gates</T>}>
      <dl className="mt-3 grid grid-cols-2 gap-4 border-b border-arch-gold pb-3">
        {loads.map((load) => (
          <div key={load.id}>
            <dt className="arch-label text-sm text-arch-forest/75">
              {load.name} <T>waiting</T>
            </dt>
            <dd className="font-arch-display text-2xl tabular-nums text-arch-forest">
              {load.waiting === null ? (
                <span className="font-arch-body text-sm">{NOT_COLLECTED}</span>
              ) : (
                load.waiting
              )}
            </dd>
          </div>
        ))}
      </dl>
      {sourceDown ? (
        <p role="status" className={SAME_FAMILY}>
          <T>Stale.</T>{" "}
          <T>Pull requests could not be read, so these gates are from the reading at</T>{" "}
          <time dateTime={new Date(status.sources.pullRequests.at).toISOString()}>
            {day(status.sources.pullRequests.at)}
          </time>
          .
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-arch-forest/75">
          {status.sources.pullRequests.ok ? <T>No pull requests</T> : NOT_COLLECTED}
        </p>
      ) : (
        <ul className="mt-1">
          {rows.map((row) => (
            <Entry key={`${row.project}-${row.pull.number}`} row={row} />
          ))}
        </ul>
      )}
    </Section>
  );
}
