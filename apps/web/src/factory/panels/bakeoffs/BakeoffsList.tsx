import { T } from "gt-react";

import { NotCollected } from "./parts";
import { BakeoffEntry } from "./BakeoffEntry";
import type { FactoryStatus } from "../../types";

export function BakeoffsList({ status }: { readonly status: FactoryStatus }) {
  const bakeoffs = status.bakeOffs;
  if (bakeoffs === undefined) {
    return (
      <p className="mt-2 text-sm text-arch-forest/75">
        <NotCollected />
      </p>
    );
  }
  if (bakeoffs.length === 0) {
    return (
      <p className="mt-2 text-sm text-arch-forest/75">
        <T>No bake-offs running</T>
      </p>
    );
  }
  return (
    <div className="mt-4 space-y-8">
      {bakeoffs.map((bakeoff) => (
        <BakeoffEntry key={bakeoff.key} bakeoff={bakeoff} />
      ))}
    </div>
  );
}
