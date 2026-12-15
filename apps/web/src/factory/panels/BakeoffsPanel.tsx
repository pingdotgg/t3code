import { T } from "gt-react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import { BakeoffsList } from "./bakeoffs/BakeoffsList";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";

export function BakeoffsPanel({ status }: PanelProps) {
  return (
    <Section id="bakeoffs" label={<T>Bake-offs</T>}>
      {isNotRead(status) ? (
        <EmptyNote>
          <T>No bake-offs yet. A bake-off appears here when the Foreman starts one for a design.</T>
        </EmptyNote>
      ) : (
        <BakeoffsList status={status} />
      )}
    </Section>
  );
}
