import { T } from "gt-react";

import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import { EmptyNote } from "./EmptyNote";
import { Merges } from "./prs/Merges";
import { OpenPrs } from "./prs/OpenPrs";
import { Ci, Migrations, Queue } from "./prs/QueueCi";
import type { PanelProps } from "./types";

export function PullRequestsPanel({ status, now }: PanelProps) {
  if (isNotRead(status)) {
    return (
      <Section id="pull-requests" label={<T>PRs and merges</T>}>
        <EmptyNote>
          <T>
            No pull requests yet. Open pull requests, merges and the merge queue appear here once a
            project is listed.
          </T>
        </EmptyNote>
      </Section>
    );
  }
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
