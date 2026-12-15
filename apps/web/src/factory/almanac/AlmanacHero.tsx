import { T, Var, plural, part, useGT } from "gt-react";
import { Fragment } from "react";

import type { FactoryStatus } from "../types";
import { boundTitle, deriveAlmanacConditions, type AlmanacCondition } from "./conditions";

function ConditionLabel({ condition }: { readonly condition: AlmanacCondition }) {
  const gt = useGT();
  switch (condition.kind) {
    case "crews-live":
      return gt`${plural(
        { count: condition.count },
        {
          one: part`${{ count: condition.count }} crew live`,
          other: part`${{ count: condition.count }} crews live`,
        },
      )}`;
    case "crews-capped":
      return gt`${plural(
        { count: condition.count },
        {
          one: part`${{ count: condition.count }} crew capped`,
          other: part`${{ count: condition.count }} crews capped`,
        },
      )}`;
    case "jobs-building":
      return gt`${plural(
        { count: condition.count },
        {
          one: part`${{ count: condition.count }} job building`,
          other: part`${{ count: condition.count }} jobs building`,
        },
      )}`;
    case "jobs-unknown":
      return gt`jobs building: Not collected yet`;
  }
}

const LINK =
  "inline-flex min-h-11 items-center underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold";

/** One calm sentence of conditions, built only from counts the data can support. */
function Conditions({ status }: { readonly status: FactoryStatus }) {
  const conditions = deriveAlmanacConditions(status);
  if (
    conditions.length === 1 &&
    conditions[0]?.kind === "jobs-building" &&
    conditions[0].count === 0
  ) {
    return <T>All quiet, with 0 jobs building.</T>;
  }
  return (
    <>
      {conditions.map((condition, index) => (
        <Fragment key={condition.kind}>
          {index === 0 ? null : index === conditions.length - 1 ? <T> and </T> : ", "}
          <ConditionLabel condition={condition} />
        </Fragment>
      ))}
      .
    </>
  );
}

export function AlmanacHero({
  status,
  now,
}: {
  readonly status: FactoryStatus;
  readonly now: number;
}) {
  const date = new Intl.DateTimeFormat("en", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(now));
  const needsYou = status.needsYou;
  const first = needsYou?.[0];

  return (
    <header className="border-t-4 border-double border-arch-forest pt-5">
      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-end">
        <div className="min-w-0">
          <h2 className="font-arch-display text-5xl leading-tight font-semibold text-balance sm:text-6xl">
            <time dateTime={new Date(now).toISOString()}>{date}</time>
          </h2>
          <p className="mt-3 max-w-xl text-base text-pretty">
            <Conditions status={status} />
          </p>
        </div>

        <section
          aria-labelledby="hero-needs-you-heading"
          className="border-t border-arch-gold pt-3 lg:border-t-0 lg:border-l lg:pl-5"
        >
          <div className="flex items-baseline justify-between gap-4">
            <h2
              id="hero-needs-you-heading"
              className="arch-label text-sm font-medium text-arch-gold"
            >
              <T>Needs you</T>
            </h2>
            <span className="font-arch-display text-3xl font-semibold">
              {needsYou === undefined ? (
                <span className="font-arch-body text-sm font-normal">
                  <T>Not collected yet</T>
                </span>
              ) : (
                needsYou.length
              )}
            </span>
          </div>
          {first === undefined ? null : (
            <p className="mt-1 text-base font-medium wrap-break-word">{boundTitle(first.title)}</p>
          )}
          {needsYou !== undefined && needsYou.length > 1 ? (
            <a href="#needs-you" className={LINK}>
              <T>
                and <Var>{needsYou.length - 1}</Var> more
              </T>
            </a>
          ) : null}
          {needsYou?.length === 0 ? (
            <p className="mt-1 text-sm text-arch-forest/75">
              <T>Nothing needs you</T>
            </p>
          ) : null}
        </section>
      </div>
    </header>
  );
}
