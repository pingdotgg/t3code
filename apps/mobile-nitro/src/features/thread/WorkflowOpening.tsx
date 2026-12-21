import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import {
  resolveWorkflowOpening,
  workflowOpeningHeadline,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { createContext, useMemo, useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";

const FOLDED_SCRIPT_LINES = 10;
const NO_THREAD_ATOM = Atom.make<EnvironmentThread | null>(null);

/** apps/mobile's useWorkflowOpening: a workflow coordinator thread's opening script and members. */
export function useWorkflowOpening(ref: ScopedThreadRef) {
  const m = useMessages();
  const threadAtom = environmentThreadDetails.threadAtom(ref);
  // Selected as a primitive so an ordinary thread's updates never change the result.
  const parentId = useAtomValue(threadAtom, (thread) =>
    thread === null
      ? null
      : workflowOpeningParentThreadId({
          thread: thread.projection.thread,
          messages: thread.projection.messages,
        }),
  );
  const projection = useAtomValue(threadAtom, (thread) =>
    parentId === null ? null : (thread?.projection ?? null),
  );
  const parentSubagents = useAtomValue(
    parentId === null
      ? NO_THREAD_ATOM
      : environmentThreadDetails.threadAtom(scopeThreadRef(ref.environmentId, parentId)),
    (parent) => (parentId === null ? null : (parent?.projection.subagents ?? null)),
  );
  const thread = projection?.thread;
  const messages = projection?.messages;
  return useMemo(
    () =>
      thread === undefined || messages === undefined
        ? null
        : resolveWorkflowOpening({ thread, messages, parentSubagents }, m),
    [thread, messages, parentSubagents, m],
  );
}

export type WorkflowOpeningValue = NonNullable<ReturnType<typeof useWorkflowOpening>>;

/** The thread's workflow opening, for the user message row it replaces. */
export const WorkflowOpeningContext = createContext<WorkflowOpeningValue | null>(null);

/** apps/mobile's ThreadWorkflowOpening: the workflow's plan in place of its script message. */
export function WorkflowOpeningBlock(props: {
  readonly threadRef: ScopedThreadRef;
  readonly opening: WorkflowOpeningValue;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
  /** Copies the whole script; the timeline owns the button. */
  readonly copyButton: ReactNode;
}) {
  const theme = useTheme();
  const m = useMessages();
  const typography = useAppearanceTypography();
  const { opening } = props;
  const headline = workflowOpeningHeadline(opening, m);
  const [expanded, setExpanded] = useState(false);
  const script = opening.script.trimEnd();
  const lines = script.split("\n");
  const canFold = lines.length > FOLDED_SCRIPT_LINES;
  const shown = canFold && !expanded ? lines.slice(0, FOLDED_SCRIPT_LINES).join("\n") : script;
  return (
    <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 8 }}>
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Icon name="point.3.connected.trianglepath.dotted" size={14} color={theme.icon} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={11} fontWeight="medium" color={theme.muted} iosRenderer="label">
            {m(msg("Workflow started"))}
          </Text>
          <Text
            fontSize={15}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {headline.title}
          </Text>
          {headline.description ? (
            <Text fontSize={13} color={theme.muted}>
              {headline.description}
            </Text>
          ) : null}
        </View>
        {headline.agents ? (
          <Text fontSize={11} color={theme.muted} iosRenderer="label">
            {headline.agents}
          </Text>
        ) : null}
      </View>
      {opening.coordinator !== null && opening.group !== null ? (
        <ThreadWorkflowGroup
          environmentId={props.threadRef.environmentId}
          subagent={opening.coordinator}
          group={opening.group}
          onOpen={props.onOpen}
        />
      ) : null}
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10 }}
        style={{ background: theme.codeBackground, cornerRadius: 8 }}
      >
        <Text
          fontSize={12}
          lineHeight={18}
          color={theme.foreground}
          {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
        >
          {shown}
        </Text>
      </View>
      <View
        layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
      >
        {canFold ? (
          <Pressable
            onPress={() => setExpanded((value) => !value)}
            layout={{ minHeight: 32, justifyContent: "center" }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.muted} iosRenderer="label">
              {expanded
                ? m(msg({ context: "collapses the workflow script" })`Show less`)
                : m(msg("Show full script"))}
            </Text>
          </Pressable>
        ) : (
          <View />
        )}
        {props.copyButton}
      </View>
    </View>
  );
}
