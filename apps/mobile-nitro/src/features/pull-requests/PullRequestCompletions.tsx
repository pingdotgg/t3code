import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestFilterOptions } from "@t3tools/contracts/pullRequest";
import {
  debouncedPullRequestCompletionSearch,
  detectPullRequestComposerTrigger,
  insertPullRequestCompletion,
  pullRequestCompletionKey,
  pullRequestCompletions,
  type PullRequestCompletion,
  type PullRequestCompletionSupport,
} from "@t3tools/shared/pullRequestComposerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { pullRequests } from "../../state/forge.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { replaceFocusedText } from "../../ui/uikit.ts";
import { PullRequestAvatar } from "./PullRequestListRow.tsx";

const LIMIT = 6;
const SEARCH_DELAY_MS = 250;
const NO_OPTIONS = Atom.make(AsyncResult.initial<PullRequestFilterOptions, never>(false));

function useDebounced<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);
  // Follows `value` after it holds still for `delayMs`.
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

type Caret = { readonly text: string; readonly at: number } | null;

/**
 * apps/mobile's usePullRequestCompletions for an uncontrolled native input: completes `@login`,
 * `#123` and GitLab `!123` from the host. Spread `inputProps` on the TextInput.
 */
export function usePullRequestCompletions(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** What the host completes (its `capabilities`); null where the field takes none. */
  readonly support: PullRequestCompletionSupport | null;
  readonly onChangeText: (text: string) => void;
}) {
  const ref = useRef<TextInputRef>(null);
  const [caret, setCaret] = useState<Caret>(null);
  // A mention completed before `)` leaves the caret where it still triggers; the list stays
  // closed there until the text changes.
  const [closed, setClosed] = useState<{ text: string; rangeStart: number } | null>(null);
  const detected =
    input.support === null || caret === null
      ? null
      : detectPullRequestComposerTrigger(caret.text, caret.at, input.support);
  const trigger = closed !== null && closed.rangeStart === detected?.rangeStart ? null : detected;
  const key = pullRequestCompletionKey(trigger);
  const sentKey = useDebounced(key, SEARCH_DELAY_MS);
  const sent =
    trigger === null ? undefined : debouncedPullRequestCompletionSearch(trigger, sentKey);
  const result = useAtomValue(
    trigger === null
      ? NO_OPTIONS
      : pullRequests.filterOptions({
          environmentId: input.environmentId,
          input:
            trigger.kind === "mention"
              ? { kind: "authors", projectId: input.projectId, ...(sent ? { query: sent } : {}) }
              : {
                  kind: "references",
                  projectId: input.projectId,
                  sigil: trigger.sigil,
                  ...(sent ? { query: sent } : {}),
                },
        }),
  );
  // Older answers stay useful while the debounced search catches up, narrowed to what is typed now.
  const candidates = pullRequestCompletions(
    trigger,
    AsyncResult.getOrElse(result, () => null),
    LIMIT,
  );
  const track = (change: {
    readonly text: string;
    readonly selectedTextRange?: { readonly start: number; readonly end: number };
  }) => {
    const range = change.selectedTextRange;
    setCaret(
      range === undefined || range.start !== range.end
        ? null
        : { text: change.text, at: range.start },
    );
  };
  return {
    kind: trigger?.kind ?? null,
    candidates,
    isLoading: result.waiting || result._tag === "Initial" || sentKey !== key,
    failed: result._tag === "Failure",
    inputProps: {
      ref,
      onTextChanged: (change: Parameters<typeof track>[0]) => {
        input.onChangeText(change.text);
        // Compared by text because the native input may echo `setText` back as a change.
        setClosed((current) => (current?.text === change.text ? current : null));
        track(change);
      },
      onSelectionChanged: track,
    },
    select: (completion: PullRequestCompletion) => {
      if (trigger === null || caret === null) return;
      const next = insertPullRequestCompletion(caret.text, trigger, completion.token);
      // Scrolling to the suggestions blurs the field, and the native edit needs focus for a moment.
      const field = ref.current;
      const blurred = field?.isFocused === false;
      if (blurred) field.focus();
      // The edit reports itself through onTextChanged; setText would clear the undo history.
      if (!replaceFocusedText(next.edit)) {
        field?.setText(next.text);
        input.onChangeText(next.text);
      }
      if (blurred) field.blur();
      setClosed(next.stillTriggers ? { text: next.text, rangeStart: trigger.rangeStart } : null);
      setCaret({ text: next.text, at: next.cursor });
    },
    reset: () => {
      ref.current?.setText("");
      setCaret(null);
      setClosed(null);
    },
  };
}

const COPY = {
  mention: {
    pending: msg("Searching users…"),
    failed: msg("Couldn't search users on the host"),
    none: msg("No matching users"),
  },
  reference: {
    pending: msg("Searching…"),
    failed: msg("Couldn't search the host"),
    none: msg("No matching issues or change requests"),
  },
} as const;

const STATE_LABEL = {
  open: msg({ context: "issue or pull request state" })`Open`,
  closed: msg({ context: "issue or pull request state" })`Closed`,
  merged: msg({ context: "issue or pull request state" })`Merged`,
} as const;

/** The `@`, `#` and `!` suggestions for a pull request text input, shown just above it. */
export function PullRequestCompletionSuggestions(props: {
  readonly completions: ReturnType<typeof usePullRequestCompletions>;
  /** Set while the text is being saved: picking one would change it past the edit guard. */
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { completions } = props;
  if (completions.kind === null) return null;
  const copy = COPY[completions.kind];
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      {completions.candidates.length === 0 ? (
        <Text
          fontSize={12}
          color={theme.tertiary}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        >
          {m(copy[completions.isLoading ? "pending" : completions.failed ? "failed" : "none"])}
        </Text>
      ) : (
        completions.candidates.map((completion, index) => (
          <Pressable
            key={completion.token}
            onPress={() => {
              if (props.disabled !== true) completions.select(completion);
            }}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            <CompletionRow completion={completion} />
            {index === completions.candidates.length - 1 ? null : (
              <View
                layout={{ position: "absolute", left: 14, right: 0, bottom: 0, height: 1 }}
                style={{ background: theme.separator }}
              />
            )}
          </Pressable>
        ))
      )}
    </View>
  );
}

function CompletionRow(props: { readonly completion: PullRequestCompletion }) {
  const m = useMessages();
  const theme = useTheme();
  const { completion } = props;
  if (completion.kind === "mention") {
    const { actor } = completion;
    return (
      <>
        <PullRequestAvatar actor={actor} size={20} />
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {actor.login}
        </Text>
        {actor.name && actor.name !== actor.login ? (
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {actor.name}
          </Text>
        ) : null}
      </>
    );
  }
  const { candidate } = completion;
  return (
    <>
      <Text
        fontSize={16}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="label"
      >
        {candidate.reference}
      </Text>
      <Text
        fontSize={14}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1 }}
      >
        {candidate.title}
      </Text>
      <Text fontSize={12} color={theme.tertiary}>
        {m(STATE_LABEL[candidate.state])}
      </Text>
    </>
  );
}
