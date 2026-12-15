import { T } from "gt-react";

import { Section } from "../almanac/Section";
import type { PanelProps } from "./types";

export function ForemanPanel(_props: PanelProps) {
  return (
    <Section id="foreman" label={<T>Foreman</T>}>
      <p className="mt-2 text-sm text-arch-forest/75">
        <T>Not collected yet</T>
      </p>
    </Section>
  );
}
