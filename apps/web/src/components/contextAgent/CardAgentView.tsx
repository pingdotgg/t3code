import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  ContextAgentCommandError,
  type ContextAgentBoardAgent,
  type ContextAgentCardAgentMessageDelivery,
  type ContextAgentCardAgentUpdate,
  type ContextAgentTranscriptMessage,
  type ContextAgentTranscriptTool,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleDashedIcon, SendIcon, XIcon } from "lucide-react";
import { useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import ChatMarkdown from "../ChatMarkdown";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { CARD_AGENT_ROLE_ICONS, cardAgentRoleLabel } from "./cardAgentPresentation";

const MESSAGES_PER_PAGE = 50;
/** The most messages one view may ask for, as the subscription's contract caps it. */
const MOST_MESSAGES = 500;

const isCommandError = Schema.is(ContextAgentCommandError);

type SendOutcome =
  | { readonly _tag: "Sent"; readonly delivery: ContextAgentCardAgentMessageDelivery }
  | { readonly _tag: "Failed"; readonly reason: ContextAgentCommandError["reason"] | null };

function sendOutcomeText(outcome: SendOutcome, resolve: MessageResolver): string {
  if (outcome._tag === "Sent") {
    switch (outcome.delivery) {
      case "queued":
        return resolve(msg("Queued. The agent reads it when its current tool call returns."));
      case "card_reopened":
        return resolve(msg("The card was reopened. The agent continues from your message."));
      case "sent_to_planner":
        return resolve(msg("The card cannot reopen, so your message went to the Goal's planner."));
    }
  }
  switch (outcome.reason) {
    case "unknown_thread":
      return resolve(msg("This thread does not run on context-agent yet."));
    case "unreachable":
      return resolve(msg("context-agent did not answer. Try again."));
    case "agent_not_found":
      return resolve(msg("context-agent no longer knows this agent."));
    case "agent_finished":
      return resolve(msg("This agent has ended, and a message does not wake it."));
    case "empty_message":
      return resolve(msg("Write a message first."));
    // Refusals of answers, which a message does not get.
    case "facts_changed":
    case "answer_conflict":
    case "not_waiting":
    case "refused":
      return resolve(msg("context-agent refused the message."));
    case null:
      return resolve(msg("Could not send the message."));
  }
}

function toolStateLabel(state: ContextAgentTranscriptTool["state"], resolve: MessageResolver) {
  switch (state) {
    case "running":
      return resolve(msg("Running", { $context: "state of a tool call" }));
    case "done":
      return resolve(msg("Done", { $context: "state of a tool call" }));
    case "failed":
      return resolve(msg("Failed", { $context: "state of a tool call" }));
  }
}

const TOOL_STATE_ICONS = {
  running: CircleDashedIcon,
  done: CheckIcon,
  failed: XIcon,
} as const;

function TranscriptMessage({ message }: { readonly message: ContextAgentTranscriptMessage }) {
  const gt = useGT();
  const m = useMessages();
  const fromAgent = message.role === "assistant";
  return (
    <li
      className={cn(
        "flex min-w-0 flex-col gap-1.5",
        !fromAgent && "rounded-lg bg-muted/60 px-3 py-2",
      )}
    >
      <p className="text-xs font-medium text-muted-foreground">
        {fromAgent
          ? gt("Agent", { $context: "heading of a context-agent board agent's own message" })
          : gt("To the agent", {
              $context: "heading of a message a context-agent board agent was sent",
            })}
      </p>
      {message.text.trim() === "" ? null : <ChatMarkdown text={message.text} cwd={undefined} />}
      {message.tools.length === 0 ? null : (
        <ul aria-label={gt("Tools it called")} className="flex flex-col gap-0.5">
          {message.tools.map((tool) => {
            const Icon = TOOL_STATE_ICONS[tool.state];
            return (
              <li
                key={tool.id}
                className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
              >
                <Icon
                  aria-hidden
                  className={cn("size-3 shrink-0", tool.state === "failed" && "text-destructive")}
                />
                <span className="min-w-0 truncate font-mono">{tool.name}</span>
                <span className="sr-only">{toolStateLabel(tool.state, m)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

function CardAgentHeader({ agent }: { readonly agent: ContextAgentBoardAgent }) {
  const m = useMessages();
  const card = agent.cardTitle ?? agent.cardId;
  return (
    <header className="flex shrink-0 items-center gap-2.5 border-b border-border/60 px-3 py-2">
      <ThreadRelationshipIcon
        fallbackIcon={CARD_AGENT_ROLE_ICONS[agent.role]}
        status={agent.status}
      />
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-medium text-foreground">
          {cardAgentRoleLabel(agent.role, m)}
        </h2>
        {card === null ? null : <p className="truncate text-xs text-muted-foreground">{card}</p>}
      </div>
      <span
        className={cn(
          "shrink-0 text-xs",
          agent.status === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {threadRelationshipStatusLabel(agent.status, m)}
      </span>
    </header>
  );
}

function CardAgentComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agent: ContextAgentBoardAgent;
}) {
  const { agent } = props;
  const gt = useGT();
  const m = useMessages();
  const sendCommand = useOrchestrationCommand(contextAgentBoardEnvironment.command, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<SendOutcome | null>(null);
  // A card's agent wakes on a message after it ends; a check or a merge does not.
  const closed = agent.role !== "card" && agent.status !== "running";
  const text = draft.trim();

  const send = async () => {
    if (sending || closed || text === "") return;
    setSending(true);
    setOutcome(null);
    const result = await sendCommand({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        command: { _tag: "SendCardAgentMessage", subagentId: agent.id, text },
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

  return (
    <form
      className="flex shrink-0 flex-col gap-2 border-t border-border/60 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <Textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        aria-label={gt("Message to this agent")}
        placeholder={gt("Write to this agent")}
        disabled={closed}
        // Sending clears the draft once the message is accepted, so it waits for the answer.
        readOnly={sending}
        rows={2}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          if (event.shiftKey || event.altKey) return;
          event.preventDefault();
          if (!event.repeat) void send();
        }}
      />
      <div className="flex items-start gap-2">
        <p
          role="status"
          className={cn(
            "min-w-0 flex-1 text-xs",
            outcome?._tag === "Failed" && !closed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {closed
            ? gt("Checks and merges take no messages after they end.")
            : outcome === null
              ? null
              : sendOutcomeText(outcome, m)}
        </p>
        <Button type="submit" size="xs" disabled={sending || closed || text === ""}>
          {sending ? <Spinner size="xs" /> : <SendIcon aria-hidden />}
          {gt("Send", { $context: "verb, sends a message to a context-agent board agent" })}
        </Button>
      </div>
    </form>
  );
}

/**
 * One context-agent board agent's conversation, newest at the bottom, following the agent as it
 * works. A client that can operate the thread also writes to the agent here.
 */
export function CardAgentView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: string;
}) {
  const [limit, setLimit] = useState(MESSAGES_PER_PAGE);
  const query = useEnvironmentQuery(
    contextAgentBoardEnvironment.cardAgent({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId, limit },
    }),
  );
  // Kept from earlier renders: React's pattern for information from previous renders. Asking for
  // older messages opens a new subscription; the transcript stays until that one answers.
  const [kept, setKept] = useState<{ readonly update: ContextAgentCardAgentUpdate } | null>(null);
  if (query.isSuccess && kept?.update !== query.data) setKept({ update: query.data });
  const update = query.isSuccess ? query.data : kept?.update;
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  if (update === undefined) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
        {query.error === null ? (
          <>
            <Spinner size="sm" />
            <T>Loading the agent's conversation…</T>
          </>
        ) : (
          <T>Could not load the agent's conversation.</T>
        )}
      </div>
    );
  }
  if (update === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-muted-foreground">
        <T>This agent is no longer available.</T>
      </div>
    );
  }
  const loadingOlder = !query.isSuccess && query.error === null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <CardAgentHeader agent={update.agent} />
      {/* column-reverse pins the scroll to the bottom while the reader is there; the single inner
          div keeps the messages in order. */}
      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto overscroll-contain">
        <div className="flex shrink-0 grow flex-col gap-3 p-3">
          {update.hasOlder && limit < MOST_MESSAGES ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="xs"
                disabled={loadingOlder}
                onClick={() => setLimit(Math.min(limit + MESSAGES_PER_PAGE, MOST_MESSAGES))}
              >
                {loadingOlder ? <Spinner size="xs" /> : null}
                <T>Show older messages</T>
              </Button>
            </div>
          ) : null}
          {update.messages.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No messages yet.</T>
            </p>
          ) : (
            <ol className="flex flex-col gap-3">
              {update.messages.map((message) => (
                <TranscriptMessage key={message.id} message={message} />
              ))}
            </ol>
          )}
        </div>
      </div>
      {canOperate ? (
        <CardAgentComposer
          environmentId={props.environmentId}
          threadId={props.threadId}
          agent={update.agent}
        />
      ) : null}
    </div>
  );
}
