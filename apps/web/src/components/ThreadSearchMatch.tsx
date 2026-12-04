import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import { searchMatchHintLabel } from "@t3tools/shared/paletteSearchCopy";
import {
  findSearchTokenRanges,
  splitSearchText,
  type SearchMatchHint,
  type SearchRange,
} from "@t3tools/shared/paletteSearch";
import { markdownProseDirection, textDirection } from "~/textDirection";

/** `text` with each range in semibold foreground. */
function HighlightedSearchText(props: { text: string; ranges: ReadonlyArray<SearchRange> }) {
  if (props.ranges.length === 0) return props.text;
  return splitSearchText(props.text, props.ranges).map((part) =>
    part.highlighted ? (
      <mark className="bg-transparent font-semibold text-foreground" key={part.start}>
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

function SearchMatchLine(props: {
  label: ReactNode;
  labelClassName: string;
  text: string;
  direction: ReturnType<typeof textDirection>;
  ranges: ReadonlyArray<SearchRange>;
}) {
  return (
    <span className="flex min-w-0 items-baseline gap-1 text-xs text-muted-foreground/85">
      <span className={`shrink-0 ${props.labelClassName}`}>{props.label}</span>
      <bdi className="min-w-0 truncate text-start" dir={props.direction}>
        <HighlightedSearchText text={props.text} ranges={props.ranges} />
      </bdi>
    </span>
  );
}

/** Why a row matched when its title does not show it: the field and its match. */
export function SearchMatchHintLine(props: { hint: SearchMatchHint }) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <SearchMatchLine
      label={gt`${{ label: searchMatchHintLabel(props.hint.field, messages) }}:`}
      labelClassName="text-muted-foreground/70"
      text={props.hint.text}
      direction={textDirection(props.hint.text)}
      ranges={props.hint.ranges}
    />
  );
}

export function ThreadSearchMatchExcerpt(props: {
  match: {
    readonly source: "user" | "assistant";
    readonly snippet: string;
    readonly query: string;
  };
}) {
  const isUser = props.match.source === "user";
  return (
    <SearchMatchLine
      label={isUser ? <T>You:</T> : <T>Agent:</T>}
      labelClassName={isUser ? "text-info-foreground" : "text-success-foreground"}
      text={props.match.snippet}
      direction={markdownProseDirection(props.match.snippet)}
      ranges={findSearchTokenRanges(props.match.snippet, props.match.query)}
    />
  );
}
