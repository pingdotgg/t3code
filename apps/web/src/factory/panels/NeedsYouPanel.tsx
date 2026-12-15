import { T } from "gt-react";

import { Section } from "../almanac/Section";
import type { PanelProps } from "./types";
import { NeedsYouList } from "./needs/NeedsYouList";

export function NeedsYouPanel(props: PanelProps) {
  return (
    <Section id="needs-you" label={<T>Needs you</T>}>
      <NeedsYouList {...props} />
    </Section>
  );
}
