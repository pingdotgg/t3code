import { T } from "gt-react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import { EmptyNote } from "./EmptyNote";
import { buildRoutingChains, formatRound } from "./routing/model";
import type { PanelProps } from "./types";

export function RoutingPanel({ status }: PanelProps) {
  const chains = buildRoutingChains(status);

  if (isNotRead(status)) {
    return (
      <Section id="routing" label={<T>Routing</T>}>
        <EmptyNote>
          <T>
            No routing yet. Why each job went to its crew, and any fix or rescue rounds, appear here
            once the Foreman delegates work.
          </T>
        </EmptyNote>
      </Section>
    );
  }

  return (
    <Section id="routing" label={<T>Routing</T>}>
      <p className="mt-2 max-w-prose text-sm text-arch-forest/75">
        <T>Why each job went to its crew, and the fix or rescue rounds that followed.</T>
      </p>
      {chains.length === 0 ? (
        <p className="mt-4 text-sm text-arch-forest/75">
          <T>Not collected yet</T>
        </p>
      ) : (
        <ul className="mt-4 space-y-4">
          {chains.map((chain) => (
            <li
              key={chain.worker.key}
              className="border-b border-arch-forest/15 pb-4 last:border-b-0 last:pb-0"
            >
              <p className="font-medium text-arch-forest">
                <span className="break-words">{chain.name}</span>
                {chain.worker.crew ? (
                  <span className="ml-2 font-normal text-arch-forest/70">
                    {chain.worker.crew}
                    {chain.worker.model ? ` · ${chain.worker.model}` : ""}
                  </span>
                ) : null}
              </p>
              <dl className="mt-2 space-y-1 text-sm">
                <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
                  <dt className="arch-label shrink-0 text-arch-gold">
                    <T>Why this crew</T>
                  </dt>
                  <dd className="text-arch-forest/85">
                    {chain.reason ?? <T>Not collected yet</T>}
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
                  <dt className="arch-label shrink-0 text-arch-gold">
                    <T>Capacity at start</T>
                  </dt>
                  <dd className="text-arch-forest/85">
                    {chain.capacityAtStart ?? <T>Not collected yet</T>}
                  </dd>
                </div>
              </dl>
              <div className="mt-2">
                <p className="arch-label text-arch-gold">
                  <T>Rounds</T>
                </p>
                {chain.rounds.length === 0 ? (
                  <p className="mt-1 text-sm text-arch-forest/75">
                    <T>Not collected yet</T>
                  </p>
                ) : (
                  <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm text-arch-forest/85">
                    {chain.rounds.map((round) => (
                      <li key={`${chain.worker.key}-${round.number}-${round.kind}`}>
                        {formatRound(round)}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
