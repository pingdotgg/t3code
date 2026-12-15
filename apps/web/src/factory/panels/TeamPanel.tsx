import { T } from "gt-react";

import { cn } from "../../lib/utils";
import { Section } from "../almanac/Section";
import { buildTeamChart, type TeamChild, type TeamSeat } from "./team/orgChart";
import type { PanelProps } from "./types";

export function TeamPanel({ status }: PanelProps) {
  const chart = buildTeamChart(status);
  return (
    <Section id="team" label={<T>Team</T>}>
      {!chart.collected ? (
        <p className="mt-2 text-sm text-arch-forest/75">
          <T>Not collected yet</T>
        </p>
      ) : (
        <>
          <ul className="mt-1" role="list">
            {chart.seats.map((seat) => (
              <SeatRow key={seat.id} seat={seat} />
            ))}
            {chart.extraParents.map(({ parent, children }) => (
              <li key={parent.key} className="border-b border-arch-forest/25 py-3 last:border-b-0">
                <ParentHead title={parent.title} />
                <ChildList items={children} />
              </li>
            ))}
          </ul>
          {chart.parentChildMissing ? (
            <p className="mt-3 text-sm text-arch-forest/75">
              <span className="arch-label">
                <T>Teammates and subagents</T>
              </span>{" "}
              <T>Not collected yet</T>
            </p>
          ) : null}
        </>
      )}
    </Section>
  );
}

function SeatRow({ seat }: { readonly seat: TeamSeat }) {
  const now = [seat.holder, seat.job].filter((part) => part !== null && part !== "").join(" · ");
  return (
    <li className="border-b border-arch-forest/25 py-3 last:border-b-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="arch-label text-base font-medium">{seat.name}</h3>
        <span
          className={cn("arch-label text-xs", seat.busy ? "text-arch-gold" : "text-arch-forest/60")}
        >
          {seat.busy ? <T>Busy</T> : <T>Idle</T>}
        </span>
      </div>
      <p className="mt-1 text-sm">
        <span className="arch-label text-arch-forest/75">
          <T>Crew</T>
        </span>{" "}
        <span>{seat.crew ?? <T>Not collected yet</T>}</span>
        <span className="mx-2 text-arch-forest/40">·</span>
        <span className="arch-label text-arch-forest/75">
          <T>Model</T>
        </span>{" "}
        <span>{seat.model ?? <T>Not collected yet</T>}</span>
      </p>
      {seat.busy ? (
        <p className="mt-1 text-sm text-arch-forest/75">
          {now === "" ? <T>Not collected yet</T> : now}
        </p>
      ) : null}
      {seat.note !== null ? (
        <p className="mt-1 text-sm italic text-arch-forest/60">{seat.note}</p>
      ) : null}
      <ChildList items={seat.children} />
    </li>
  );
}

function ParentHead({ title }: { readonly title: string }) {
  return <h3 className="arch-label text-base font-medium">{title}</h3>;
}

function ChildList({ items }: { readonly items: readonly TeamChild[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1 border-l-2 border-arch-gold/60 pl-3" role="list">
      {items.map((child) => (
        <li key={child.key} className="text-sm">
          <span className="font-medium">{child.title}</span>
          {child.crew !== null || child.model !== null ? (
            <span className="ml-2 text-arch-forest/60">
              {[child.crew, child.model].filter((part) => part !== null).join(" · ")}
            </span>
          ) : null}
          <span className="arch-label ml-2 text-xs text-arch-forest/60">{child.state}</span>
        </li>
      ))}
    </ul>
  );
}
