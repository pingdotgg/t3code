import { T } from "gt-react";

import { isNotRead } from "../emptyStatus";
import { Section } from "../almanac/Section";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";
import { NeedsYouList } from "./needs/NeedsYouList";

export function NeedsYouPanel(props: PanelProps) {
  return (
    <Section id="needs-you" label={<T>Needs you</T>}>
      {isNotRead(props.status) ? (
        <EmptyNote>
          <T>
            Nothing is listed yet. Decisions, sign-ins, top-ups and blind picks that wait on you
            appear here.
          </T>
        </EmptyNote>
      ) : (
        <NeedsYouList {...props} />
      )}
    </Section>
  );
}
