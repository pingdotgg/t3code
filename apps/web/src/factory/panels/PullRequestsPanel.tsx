import { T } from "gt-react";

import { Section } from "../almanac/Section";
import type { PanelProps } from "./types";

export function PullRequestsPanel(_props: PanelProps) {
  return (
    <Section id="pull-requests" label={<T>PRs and merges</T>}>
      <p className="mt-2 text-sm text-arch-forest/75">
        <T>Not collected yet</T>
      </p>
    </Section>
  );
}
