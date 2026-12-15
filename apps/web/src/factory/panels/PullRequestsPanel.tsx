import { T } from "gt-react";

import { Section } from "../almanac/Section";
import { Merges } from "./prs/Merges";
import { OpenPrs } from "./prs/OpenPrs";
import { Ci, Migrations, Queue } from "./prs/QueueCi";
import type { PanelProps } from "./types";

export function PullRequestsPanel({ status, now }: PanelProps) {
  return (
    <Section id="pull-requests" label={<T>PRs and merges</T>}>
      <OpenPrs status={status} now={now} />
      <Merges status={status} now={now} />
      <Queue status={status} now={now} />
      <Migrations status={status} now={now} />
      <Ci status={status} now={now} />
    </Section>
  );
}
