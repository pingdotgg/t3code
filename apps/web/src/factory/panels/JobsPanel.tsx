import { T } from "gt-react";

import { Section } from "../almanac/Section";
import type { PanelProps } from "./types";

export function JobsPanel(_props: PanelProps) {
  return (
    <Section id="jobs" label={<T>Jobs</T>}>
      <p className="mt-2 text-sm text-arch-forest/75">
        <T>Not collected yet</T>
      </p>
    </Section>
  );
}
