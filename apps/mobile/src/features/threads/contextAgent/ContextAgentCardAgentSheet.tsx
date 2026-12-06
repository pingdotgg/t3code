import {
  type CardAgentSendOutcome,
  cardAgentRoleLabel,
  cardAgentSendOutcomeText,
  cardAgentTakesMessages,
  transcriptToolStateLabel,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  ContextAgentCommandError,
  type ContextAgentBoardAgent,
  type ContextAgentCardAgentUpdate,
  type ContextAgentTranscriptMessage,
  type ContextAgentTranscriptTool,
} from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import type * as React from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ControlPill } from "../../../components/ui/ControlPill";
import { KeyboardSheetBody } from "../../../components/ui/KeyboardSheetBody";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { cn } from "../../../lib/cn";
import { SelectableMarkdownText } from "../../../native/SelectableMarkdownText";
import { contextAgentBoardEnvironment } from "../../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../../state/query";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../../files/FileMarkdownPreview";
import { BOARD_AGENT_STATUS, type CardAgentTarget } from "./goalBoardTarget";

const MESSAGES_PER_PAGE = 50;
/** The most messages one view may ask for, as the subscription's contract caps it. */
const MOST_MESSAGES = 500;

const isCommandError = Schema.is(ContextAgentCommandError);

const TOOL_STATE_SYMBOLS = {
  running: "circle.dashed",
  done: "checkmark",
  failed: "xmark",
} satisfies Record<ContextAgentTranscriptTool["state"], AppSymbolName>;

function TranscriptMessage({ message }: { readonly message: ContextAgentTranscriptMessage }) {
  const gt = useGT();
  const m = useMessages();
  const styles = useMarkdownPreviewStyles();
  const fromAgent = message.role === "assistant";
  return (
    <View className={cn("gap-1.5", !fromAgent && "rounded-2xl bg-subtle px-3.5 py-2.5")}>
      <Text className="font-t3-medium text-xs text-foreground-muted">
        {fromAgent
          ? gt("Agent", { $context: "heading of a context-agent board agent's own message" })
          : gt("To the agent", {
              $context: "heading of a message a context-agent board agent was sent",
            })}
      </Text>
      {message.text.trim() === "" ? null : (
        <SelectableMarkdownText markdown={message.text} textStyle={styles.nativeTextStyle} />
      )}
      {message.tools.length === 0 ? null : (
        <View accessibilityLabel={gt("Tools it called")} className="gap-0.5">
          {message.tools.map((tool) => (
            <View
              key={tool.id}
              accessible
              accessibilityLabel={`${tool.name}, ${transcriptToolStateLabel(tool.state, m)}`}
              className="flex-row items-center gap-1.5"
            >
              <SymbolView
                name={TOOL_STATE_SYMBOLS[tool.state]}
                size={11}
                tintColorClassName={
                  tool.state === "failed" ? "accent-danger-foreground" : "accent-foreground-muted"
                }
              />
              <Text
                numberOfLines={1}
                className="min-w-0 shrink font-mono text-xs text-foreground-muted"
              >
                {tool.name}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

/**
 * The text box under an agent's conversation. A card's agent takes a message whether it runs or
 * ended; a check or merge that ended takes none, and the box says so.
 */
function useCardAgentComposer(target: CardAgentTarget, agent: ContextAgentBoardAgent | null) {
  const gt = useGT();
  const m = useMessages();
  const sendCommand = useAtomCommand(contextAgentBoardEnvironment.command, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<CardAgentSendOutcome | null>(null);
  const closed = agent !== null && !cardAgentTakesMessages(agent);
  const text = draft.trim();
  const canSend = agent !== null && !sending && !closed && text !== "";

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setOutcome(null);
    const result = await sendCommand({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        command: { _tag: "SendCardAgentMessage", subagentId: target.subagentId, text },
      },
    });
    setSending(false);
    if (result._tag === "Success") {
      // A message is answered with where it went.
      if (result.value._tag !== "CardAgentMessageSent") return;
      setDraft("");
      setOutcome({ _tag: "Sent", delivery: result.value.delivery });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = Option.getOrNull(Cause.findErrorOption(result.cause));
    setOutcome({ _tag: "Failed", reason: isCommandError(error) ? error.reason : null });
  };

  const statusText = closed
    ? gt("Checks and merges take no messages after they end.")
    : outcome === null
      ? null
      : cardAgentSendOutcomeText(outcome, m);
  const status =
    statusText === null ? null : (
      <Text
        accessibilityLiveRegion="polite"
        className={cn(
          "pt-2 text-xs",
          outcome?._tag === "Failed" && !closed
            ? "text-danger-foreground"
            : "text-foreground-muted",
        )}
      >
        {statusText}
      </Text>
    );
  const toolbar = (
    <>
      <TextInput
        multiline
        value={draft}
        onChangeText={setDraft}
        accessibilityLabel={gt("Message to this agent")}
        placeholder={gt("Write to this agent")}
        // Sending clears the draft once the message is accepted, so it waits for the answer.
        editable={!closed && !sending}
        className="max-h-32 min-w-0 flex-1"
      />
      <ControlPill
        icon="arrow.up"
        variant="primary"
        accessibilityLabel={gt("Send", {
          $context: "verb, sends a message to a context-agent board agent",
        })}
        disabled={!canSend}
        onPress={() => void send()}
      />
    </>
  );
  return { status, toolbar };
}

/**
 * One context-agent board agent's conversation, newest at the bottom, following the agent as it
 * works. A client that can operate the thread also writes to the agent here.
 */
export function ContextAgentCardAgentSheet({ route }: StaticScreenProps<CardAgentTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [limit, setLimit] = useState(MESSAGES_PER_PAGE);
  const query = useEnvironmentQuery(
    contextAgentBoardEnvironment.cardAgent({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, subagentId: target.subagentId, limit },
    }),
  );
  // Kept from earlier renders: React's pattern for information from previous renders. Asking for
  // older messages opens a new subscription; the transcript stays until that one answers.
  const [kept, setKept] = useState<{ readonly update: ContextAgentCardAgentUpdate } | null>(null);
  if (query.isSuccess && kept?.update !== query.data) setKept({ update: query.data });
  const update = query.isSuccess ? query.data : kept?.update;
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const agent = update?.agent ?? null;
  const composer = useCardAgentComposer(target, agent);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  // Follows new messages only while the reader is already at the end.
  const atEnd = useRef(true);
  const loadingOlder = !query.isSuccess && query.error === null;

  const card = agent === null ? null : (agent.cardTitle ?? agent.cardId);
  const subtitle =
    agent === null
      ? undefined
      : card === null
        ? m(BOARD_AGENT_STATUS[agent.status].label)
        : `${card} · ${m(BOARD_AGENT_STATUS[agent.status].label)}`;

  const body =
    update === undefined ? (
      <View className="flex-row items-center gap-2 pt-6">
        {query.error === null ? <AppActivityIndicator size="small" /> : null}
        <Text className="text-sm text-foreground-muted">
          {query.error === null ? (
            <T>Loading the agent's conversation…</T>
          ) : (
            <T>Could not load the agent's conversation.</T>
          )}
        </Text>
      </View>
    ) : update === null ? (
      <Text className="pt-6 text-sm text-foreground-muted">
        <T>This agent is no longer available.</T>
      </Text>
    ) : (
      <>
        {update.hasOlder && limit < MOST_MESSAGES ? (
          <View className="items-center">
            <Button
              size="compact"
              tone="text"
              label={gt("Show older messages")}
              loading={loadingOlder}
              onPress={() => setLimit(Math.min(limit + MESSAGES_PER_PAGE, MOST_MESSAGES))}
            />
          </View>
        ) : null}
        {update.messages.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>No messages yet.</T>
          </Text>
        ) : (
          update.messages.map((message) => <TranscriptMessage key={message.id} message={message} />)
        )}
      </>
    );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={agent === null ? target.title : cardAgentRoleLabel(agent.role, m)}
        subtitle={subtitle}
        onClose={() => navigation.goBack()}
      />
      <KeyboardSheetBody toolbar={canOperate && agent !== null ? composer.toolbar : undefined}>
        <ScrollView
          ref={scroll}
          nestedScrollEnabled
          className="flex-1"
          contentContainerClassName="gap-3 pb-3"
          keyboardShouldPersistTaps="handled"
          // An earlier page lands above what is being read without moving it.
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          scrollEventThrottle={64}
          onScroll={({ nativeEvent }) => {
            const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
            atEnd.current = contentSize.height - layoutMeasurement.height - contentOffset.y < 80;
          }}
          onContentSizeChange={() => {
            if (atEnd.current) scroll.current?.scrollToEnd({ animated: false });
          }}
        >
          {body}
        </ScrollView>
        {canOperate ? composer.status : null}
      </KeyboardSheetBody>
    </View>
  );
}
