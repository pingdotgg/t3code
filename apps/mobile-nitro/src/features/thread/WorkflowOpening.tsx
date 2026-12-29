import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveWorkflowOpening,
  workflowOpeningHeadline,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { resolveMarkdownFontSizes } from "../../state/preferences.logic.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { CopyButton, useOpenAgentThread } from "./Timeline.tsx";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";

const FOLDED_SCRIPT_LINES = 10;

/** The parent of the workflow whose script is `messageId`, or null for any other message. */
export function useWorkflowOpeningParentId(ref: ScopedThreadRef, messageId: string) {
  return useAtomValue(environmentThreadDetails.threadOutlineAtom(ref), (outline) => {
    if (outline === null) return null;
    const { thread, messages } = outline.projection;
    return messages.find((message) => message.role === "user")?.id === messageId
      ? workflowOpeningParentThreadId({ thread, messages })
      : null;
  });
}

/** apps/mobile's ThreadWorkflowOpening: the workflow's plan in place of its script message. */
export function WorkflowOpening(props: {
  readonly threadRef: ScopedThreadRef;
  readonly parentThreadId: ThreadId;
}) {
  const { environmentId, threadId } = props.threadRef;
  const theme = useTheme();
  const m = useMessages();
  const typography = useAppearanceTypography();
  const { appearance } = typography;
  const sizes = resolveMarkdownFontSizes(
    appearance.baseFontSize,
    appearance.isCodeFontSizeCustom ? appearance.codeFontSize : null,
  );
  const openAgentThread = useOpenAgentThread();
  const [expanded, setExpanded] = useState(false);
  const projection = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(props.threadRef),
    (outline) => outline?.projection ?? null,
  );
  const parentSubagents = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(scopeThreadRef(environmentId, props.parentThreadId)),
    (outline) => outline?.projection.subagents ?? null,
  );
  const opening =
    projection === null ? null : resolveWorkflowOpening({ ...projection, parentSubagents }, m);
  if (opening === null) return null;
  const coordinator = parentSubagents?.find((subagent) => subagent.childThreadId === threadId);
  const headline = workflowOpeningHeadline(opening, m);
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
      {coordinator !== undefined && opening.group !== null ? (
        <ThreadWorkflowGroup
          environmentId={environmentId}
          subagent={coordinator}
          group={opening.group}
          onOpen={(childThreadId, title) =>
            openAgentThread({ environmentId, threadId: childThreadId }, title)
          }
        />
      ) : null}
      {/* Plain text, not a markdown code block: the block's own copy button would copy only the folded lines. */}
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10 }}
        style={{ background: theme.codeBackground, cornerRadius: 8 }}
      >
        <Text
          fontSize={sizes.codeBlock}
          lineHeight={sizes.codeBlockLineHeight}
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
        <CopyButton text={script} title={m(msg("Copy code"))} />
      </View>
    </View>
  );
}
