import { T, useGT, useMessages } from "gt-react";
import { searchMatchHintLabel } from "@t3tools/shared/paletteSearchCopy";
import {
  findSearchTokenRanges,
  splitSearchText,
  type SearchMatchHint,
  type SearchRange,
} from "@t3tools/shared/paletteSearch";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import { textDirection } from "~/textDirection";

/** `text` with each range in semibold foreground. */
function HighlightedSearchText(props: { text: string; ranges: ReadonlyArray<SearchRange> }) {
  return (
    <bdi dir={textDirection(props.text)}>
      {splitSearchText(props.text, props.ranges).map((part) =>
        part.highlighted ? (
          <mark className="bg-transparent font-semibold text-foreground" key={part.start}>
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </bdi>
  );
}

/** Why a row matched when its title does not show it: the field and its match. */
export function SearchMatchHintLine(props: { hint: SearchMatchHint }) {
  const gt = useGT();
  const messages = useMessages();
  const privacyKind =
    props.hint.field === "project" || props.hint.field === "environment"
      ? "project"
      : props.hint.field === "branch"
        ? isSensitiveBranchName(props.hint.text)
          ? "title"
          : undefined
        : "title";
  return (
    <span className="truncate text-xs text-muted-foreground/85">
      <span className="text-muted-foreground/70">
        {gt`${{ label: searchMatchHintLabel(props.hint.field, messages) }}:`}
      </span>{" "}
      <span data-privacy={privacyKind}>
        <HighlightedSearchText text={props.hint.text} ranges={props.hint.ranges} />
      </span>
    </span>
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
    <span className="truncate text-xs text-muted-foreground/85">
      <span className={isUser ? "text-info-foreground" : "text-success-foreground"}>
        {isUser ? <T>You:</T> : <T>Agent:</T>}
      </span>{" "}
      <span data-privacy="message">
        <HighlightedSearchText
          text={props.match.snippet}
          ranges={findSearchTokenRanges(props.match.snippet, props.match.query)}
        />
      </span>
    </span>
  );
}
