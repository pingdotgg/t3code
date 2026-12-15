import { T, Var } from "gt-react";

import { SubHead } from "./parts";
import type { Bakeoff, Shots } from "./data";
import { PickButtons } from "./PickButtons";
import { SHOT_WIDTHS, SIDE_LABELS } from "./data";

const ACTION =
  "-mx-2 inline-flex min-h-11 cursor-pointer items-center px-2 underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold";

export function BakeoffEntry({ bakeoff }: { readonly bakeoff: Bakeoff }) {
  return (
    <article className="min-w-0 border-t border-arch-forest/25 pt-4">
      <h3 className="font-arch-display text-2xl font-semibold text-balance">{bakeoff.title}</h3>
      {bakeoff.project !== null ? (
        <p className="mt-1 text-sm text-arch-forest/75">{bakeoff.project}</p>
      ) : null}
      <ul className="mt-3 grid gap-1 text-sm">
        <li className="flex flex-wrap items-baseline gap-x-2">
          <span className="arch-label text-arch-gold">
            <T>Brief</T>
          </span>{" "}
          <a href={bakeoff.briefUrl} target="_blank" rel="noreferrer" className={ACTION}>
            <T>Open brief</T>
          </a>
        </li>
        <li>
          <T>
            Builds: <Var>{`${bakeoff.builds.done} of ${bakeoff.builds.total}`}</Var>
          </T>
        </li>
        <li>
          <T>
            Judging progress: <Var>{bakeoff.judged}</Var>
          </T>
        </li>
      </ul>
      <SubHead id={`${bakeoff.key}-blind-sheet`}>
        <T>Blind sheet</T>
      </SubHead>
      <div className="mt-4 space-y-6">
        {bakeoff.pairs.map((pair) => (
          <BakeoffPair key={pair.direction} pair={pair} />
        ))}
        <BakeoffOverall bakeoff={bakeoff} />
        <BakeoffKey bakeoff={bakeoff} />
      </div>
    </article>
  );
}

function BakeoffPair({ pair }: { readonly pair: Bakeoff["pairs"][number] }) {
  return (
    <div className="border-b border-arch-forest/25 py-3">
      <p className="font-medium">{pair.direction}</p>
      <div className="mt-2 grid gap-4 sm:grid-cols-2">
        <Side label="A" shots={pair.a} />
        <Side label="B" shots={pair.b} />
      </div>
      {pair.pick === null ? (
        <PickButtons id={pair.direction} choices={SIDE_LABELS} />
      ) : (
        <p className="mt-2 text-sm">
          <T>
            Picked: <Var>{pair.pick === "a" ? "A" : "B"}</Var>
          </T>
        </p>
      )}
    </div>
  );
}

function BakeoffOverall({ bakeoff }: { readonly bakeoff: Bakeoff }) {
  if (bakeoff.overallPick !== null) {
    return (
      <p>
        <T>
          Overall: <Var>{bakeoff.overallPick}</Var>
        </T>
      </p>
    );
  }
  const directions = [...new Set(bakeoff.pairs.map((pair) => pair.direction))];
  if (directions.length === 0) return null;
  return <PickButtons id="overall" choices={directions} />;
}

function BakeoffKey({ bakeoff }: { readonly bakeoff: Bakeoff }) {
  // The key stays sealed until every pick is in, whatever the writer sent.
  const sealed = bakeoff.pairs.some((pair) => pair.pick === null) || bakeoff.overallPick === null;
  if (bakeoff.revealedKey === null || sealed) return null;
  return (
    <div>
      <p className="arch-label text-arch-gold">
        <T>Key</T>
      </p>
      <ul className="mt-1 grid gap-1 text-sm">
        {bakeoff.revealedKey.map((entry) => (
          <li key={entry.direction}>
            <p className="font-medium">{entry.direction}</p>
            <p>{entry.a}</p>
            <p>{entry.b}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Side({ label, shots }: { readonly label: "A" | "B"; readonly shots: Shots }) {
  return (
    <div>
      <p className="arch-label text-xs font-medium text-arch-gold">{label}</p>
      {SHOT_WIDTHS.map((width) => {
        const href = shots[`w${width}`];
        return (
          <p key={width} className="text-sm">
            <a href={href} target="_blank" rel="noreferrer" className={ACTION}>
              <T>
                Screenshot at <Var>{width}</Var>
              </T>
            </a>
          </p>
        );
      })}
    </div>
  );
}
