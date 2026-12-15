import { T } from "gt-react";

import { Section } from "../almanac/Section";
import { BakeoffsList } from "./bakeoffs/BakeoffsList";
import type { PanelProps } from "./types";

export function BakeoffsPanel({ status }: PanelProps) {
  return (
    <Section id="bakeoffs" label={<T>Bake-offs</T>}>
      <BakeoffsList status={status} />
    </Section>
  );
}
