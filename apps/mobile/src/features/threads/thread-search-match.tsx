import { findSearchTokenRanges, splitSearchText } from "@t2code/shared/paletteSearch";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t2code/shared/textDirection";
import type { EnvironmentThreadSearchMatch } from "@t2code/client-runtime/state/thread-search";

import { useGT } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function ThreadSearchMatchExcerpt(props: {
  readonly match: EnvironmentThreadSearchMatch;
  readonly query: string;
  readonly selected?: boolean;
  readonly compact?: boolean;
  readonly sidebar?: boolean;
}) {
  const gt = useGT();
  const isUser = props.match.source === "user";
  const parts = splitSearchText(
    props.match.snippet,
    findSearchTokenRanges(props.match.snippet, props.query),
  );
  return (
    <Text
      className={cn(
        props.compact ? "text-sm" : "text-xs",
        props.selected
          ? "text-thread-selected-foreground-muted"
          : props.sidebar
            ? "text-drawer-foreground-muted"
            : "text-foreground-muted",
      )}
      numberOfLines={1}
    >
      <Text
        className={cn(
          props.compact ? "text-sm font-t2-medium" : "text-xs font-t2-medium",
          props.selected
            ? "text-thread-selected-foreground"
            : isUser
              ? props.sidebar
                ? "text-drawer-foreground-muted"
                : "text-foreground-secondary"
              : "text-adaptive-emerald-600-400",
        )}
      >
        {isUser
          ? gt({ context: "label before a search snippet the user wrote" })`You:`
          : gt({ context: "label before a search snippet the agent wrote" })`Agent:`}{" "}
      </Text>
      {textDirectionIsolate(props.match.snippet)}
      {parts.map((part) => (
        <Text
          className={cn(
            props.compact ? "text-sm" : "text-xs",
            part.highlighted && "font-t2-bold",
            props.selected
              ? "text-thread-selected-foreground"
              : part.highlighted
                ? props.sidebar
                  ? "text-drawer-foreground"
                  : "text-foreground"
                : props.sidebar
                  ? "text-drawer-foreground-muted"
                  : "text-foreground-muted",
          )}
          key={part.start}
        >
          {part.text}
        </Text>
      ))}
      {POP_DIRECTIONAL_ISOLATE}
    </Text>
  );
}
