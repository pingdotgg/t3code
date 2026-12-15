import { T, useGT, Var } from "gt-react";

import type { FactoryStatus } from "../../types";
import { DAYS, mergeWindow, unreadable, waveRows } from "./data";
import { NotCollected, RED, Stale, SubHead } from "./parts";

const W = 280;
const H = 64;
const SLOT = W / DAYS;

/** A ruled bar chart as plain SVG: forest rules and labels, gold bars, no motion. */
function MergeBars({
  days,
  name,
}: {
  readonly days: ReadonlyArray<{ day: string; count: number }>;
  readonly name: string;
}) {
  const gt = useGT();
  const top = Math.max(1, ...days.map(({ count }) => count));
  const total = days.reduce((sum, { count }) => sum + count, 0);
  return (
    <figure className="mt-2 max-w-md">
      <svg
        viewBox={`0 0 ${W} ${H + 18}`}
        role="img"
        aria-label={gt`${name}: ${total} merges in the last 14 days`}
        className="h-auto w-full text-arch-forest"
      >
        {[0, 0.5, 1].map((line) => (
          <line
            key={line}
            x1="0"
            x2={W}
            y1={H - line * H}
            y2={H - line * H}
            stroke="currentColor"
            strokeOpacity={line === 0 ? 1 : 0.25}
            strokeWidth="0.75"
          />
        ))}
        {days.map(({ day, count }, index) => (
          <rect
            key={day}
            x={index * SLOT + 2}
            width={SLOT - 4}
            y={H - (count / top) * H}
            height={(count / top) * H}
            className="fill-arch-gold"
          >
            <title>{`${day}: ${count}`}</title>
          </rect>
        ))}
        <text x="0" y={H + 15} fontSize="11" fill="currentColor" className="tabular-nums">
          {days[0]?.day.slice(5)}
        </text>
        <text
          x={W / 2}
          y={H + 15}
          fontSize="11"
          fill="currentColor"
          textAnchor="middle"
          className="tabular-nums"
        >
          {days[Math.floor(DAYS / 2)]?.day.slice(5)}
        </text>
        <text
          x={W}
          y={H + 15}
          fontSize="11"
          fill="currentColor"
          textAnchor="end"
          className="tabular-nums"
        >
          {days.at(-1)?.day.slice(5)}
        </text>
      </svg>
      <figcaption className="text-sm tabular-nums">
        <T>
          <Var>{total}</Var> merged in 14 days
        </T>
      </figcaption>
      <table className="sr-only">
        <caption>{gt`${name}: merges per day`}</caption>
        <thead>
          <tr>
            <th scope="col">{gt`Day`}</th>
            <th scope="col">{gt`Merges`}</th>
          </tr>
        </thead>
        <tbody>
          {days.map(({ day, count }) => (
            <tr key={day}>
              <th scope="row">{day}</th>
              <td>{count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

export function Merges({ status, now }: { readonly status: FactoryStatus; readonly now: number }) {
  return (
    <>
      <SubHead id="prs-merges">
        <T>Merges, last 14 days</T>
      </SubHead>
      {status.projects.map((project) => {
        const days = mergeWindow(project, now);
        const failed = unreadable(status, project);
        const waves = waveRows(project);
        return (
          <div key={project.key} className="mt-4">
            <h4 className="font-arch-display text-xl font-semibold">
              {project.name}
              <Stale at={project.source.at} now={now} />
            </h4>
            {failed && project.mergesByDay.length === 0 ? (
              <p className="mt-1 text-sm">
                <NotCollected />
              </p>
            ) : (
              <>
                {failed ? (
                  <p className={`mt-1 text-sm font-medium ${RED}`}>
                    <T>Could not be read just now. These are the last counts.</T>
                  </p>
                ) : null}
                <MergeBars days={days} name={project.name} />
              </>
            )}
            <h5 className="arch-label mt-3 text-sm text-arch-gold">
              <T>Pull requests by wave</T>
            </h5>
            {waves.length === 0 ? (
              <p className="text-sm">{failed ? <NotCollected /> : <T>None listed.</T>}</p>
            ) : (
              <table className="mt-1 w-full max-w-md text-left text-sm tabular-nums">
                <caption className="sr-only">{project.name}</caption>
                <thead>
                  <tr className="border-b border-arch-forest/40">
                    <th scope="col" className="py-1 font-medium">
                      <T>Wave</T>
                    </th>
                    <th scope="col" className="py-1 text-right font-medium">
                      <T>Open</T>
                    </th>
                    <th scope="col" className="py-1 text-right font-medium">
                      <T>Merged</T>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {waves.map(({ wave, open, merged }) => (
                    <tr key={wave ?? "none"} className="border-b border-arch-forest/25">
                      <th scope="row" className="py-1 font-normal">
                        {wave === null ? (
                          <T>No wave</T>
                        ) : (
                          <T>
                            Wave <Var>{wave}</Var>
                          </T>
                        )}
                      </th>
                      <td className="py-1 text-right">{open}</td>
                      <td className="py-1 text-right">{merged}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        );
      })}
    </>
  );
}
