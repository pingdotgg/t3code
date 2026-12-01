import { useAtom } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DispatchDecisionCard, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, use, useEffect, useEffectEvent, useState } from "react";

import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import {
  DECISION_LABEL,
  decisionAnswerCommand,
  decisionAnswerView,
  decisionContextLabel,
  decisionCourse,
  type DecisionAnswerAttempt,
  type DecisionCourse,
} from "~/pluginCards/decision/decisionPanel.logic";
import { answerPluginDecision } from "~/rpc/pluginCards";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatShortTimestamp } from "~/timestampFormat";
import { CommandBlock } from "../CommandBlock";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { BackgroundThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerOptionRow } from "./ComposerOptionRow";

// Outlives the panel, so a failure whose outcome is unknown still offers Try again after the
// panel remounts on reconnect or a thread switch.
const answerAttemptAtom = Atom.family((_key: string) =>
  Atom.make<DecisionAnswerAttempt | null>(null).pipe(Atom.keepAlive),
);

const UNCONFIRMED_ANSWER = msg("The connection dropped before the answer was confirmed.");
// Older servers can emit an identical failure after the 30-second recording window.
const REUSED_RETRY_WAIT_MS = 31_000;

function courseHeadline(
  course: DecisionCourse,
  applyAfter: string | null,
  formatTime: (iso: string) => string,
  resolve: MessageResolver,
): string | null {
  switch (course.type) {
    case "default":
      return course.protectedStop
        ? resolve(msg("Holding off at {time} unless you approve", { time: formatTime(course.at) }))
        : resolve(
            msg("Going with {option} at {time}", {
              option: course.optionLabel,
              time: formatTime(course.at),
            }),
          );
    case "overdue":
      return applyAfter === null
        ? resolve(
            msg("Default {option} is overdue; nothing applied it", { option: course.optionLabel }),
          )
        : resolve(
            msg("Default {option} was due at {time}; nothing applied it", {
              option: course.optionLabel,
              time: formatTime(applyAfter),
            }),
          );
    case "recommended":
    case "choose":
      return null;
  }
}

export const ComposerPluginDecisionPanel = memo(function ComposerPluginDecisionPanel({
  decision,
  index,
  total,
  threadRef,
}: {
  decision: DispatchDecisionCard;
  index: number;
  total: number;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const messages = useMessages();
  const data = decision.data;
  const [attempt, setAttempt] = useAtom(
    answerAttemptAtom(JSON.stringify([threadRef.environmentId, decision.id])),
  );
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const formatTime = (iso: string) => formatShortTimestamp(iso, timestampFormat);
  const course = decisionCourse(data, useNowMinute());
  const [collapsed, setCollapsed] = useState(
    () => course.type === "overdue" || (course.type === "default" && !course.protectedStop),
  );
  const [showOtherOptions, setShowOtherOptions] = useState(false);
  const answerDecision = useAtomCommand(answerPluginDecision, { reportFailure: false });
  const backgroundThread = use(BackgroundThreadContext);
  const reusedRetryDeadlinePassed = useDeadlinePassed(
    attempt?.status === "sent" ? attempt.reusedRetryDeadline : null,
  );
  const view = decisionAnswerView(decision, attempt, reusedRetryDeadlinePassed, messages);
  const busy = view.status === "posting" || view.status === "recording";
  const selectedKey = busy
    ? view.optionKey
    : (pickedKey ?? (view.status === "failed" ? view.optionKey : null));
  const recommendedKey =
    course.type === "recommended"
      ? (data.options.find((option) => option.recommended)?.key ?? null)
      : null;
  // An answer under way for another option keeps the full list, so it shows which one.
  const showOptions =
    recommendedKey === null ||
    showOtherOptions ||
    (view.status !== "idle" && view.optionKey !== recommendedKey);

  const send = async (optionKey: string) => {
    setAttempt({ status: "sending", optionKey });
    const result = await answerDecision({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, cardId: decision.id, optionKey },
    });
    if (result._tag === "Success") {
      setAttempt({
        status: "sent",
        optionKey,
        cardAtSend: decision,
        reusedRetryDeadline:
          result.value.delivery === "reused" &&
          data.answer?.status === "failed" &&
          data.answer.attemptId === undefined
            ? Date.now() + REUSED_RETRY_WAIT_MS
            : null,
      });
      return;
    }
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    setAttempt({
      status: "failed",
      optionKey,
      cardAtSend: decision,
      message:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : messages(UNCONFIRMED_ANSWER),
    });
  };

  const progressStatus = data.answer?.status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains reported server progress across panel remounts
  useEffect(() => {
    if (
      attempt?.status !== "sent" ||
      (progressStatus !== "posting" && progressStatus !== "recording")
    ) {
      return;
    }
    setAttempt((current) =>
      current === attempt ? { status: "reported", optionKey: attempt.optionKey } : current,
    );
  }, [attempt, progressStatus, setAttempt]);

  const pickFromShortcut = useEffectEvent((digit: number) => {
    const option = data.options[digit - 1];
    if (option) setPickedKey(option.key);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener so digit keys pick an option
  useEffect(() => {
    if (busy || collapsed || !showOptions || backgroundThread) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      if (
        target instanceof HTMLElement &&
        target.closest(
          'select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
        )
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      event.preventDefault();
      pickFromShortcut(digit);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [backgroundThread, busy, collapsed, showOptions]);

  const context = decisionContextLabel(data, messages);
  const headline = courseHeadline(course, data.applyAfter, formatTime, messages);
  const headerText = headline ?? (collapsed ? data.question : null);
  const terminalOnly = data.answerable === "terminal-only";
  const primaryLabel = (idle: string) =>
    busy ? gt("Recording answer…") : view.status === "failed" ? gt("Try again") : idle;
  const answerStatus = (
    <p
      role={view.status === "failed" ? "alert" : "status"}
      className={cn(
        "min-w-0 flex-1 text-xs",
        view.status === "failed" ? "text-destructive-foreground" : "text-secondary-label",
      )}
    >
      {view.status === "failed"
        ? view.message
        : gt("Your answer is posted as a message in this chat.")}
    </p>
  );
  const optionDescription = (option: DispatchDecisionCard["data"]["options"][number]) => {
    if (
      option.key === data.defaultKey &&
      data.applyAfter !== null &&
      (course.type === "default" || course.type === "overdue")
    ) {
      return gt("Default · {time}", { time: formatTime(data.applyAfter) });
    }
    return option.recommended
      ? gt("Recommended", { $context: "the option the agent suggests" })
      : undefined;
  };

  return (
    <Collapsible open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
      <CollapsibleTrigger
        render={<ComposerBanner.Row render={<button type="button" />} />}
        title={
          collapsed
            ? gt("Show the decision and its options")
            : gt("Hide the decision and its options")
        }
        className="px-4 py-1.5"
      >
        <ComposerBanner.Content>
          <span className="flex-none text-warning-foreground">{messages(DECISION_LABEL)}</span>
          <span
            className={cn(
              "min-w-0 truncate text-muted-foreground",
              headerText !== null && "max-w-1/3",
            )}
          >
            {context}
          </span>
          {headerText === null ? null : (
            <>
              <ComposerBanner.Separator />
              <span className="min-w-0 flex-1 truncate text-secondary-label">{headerText}</span>
            </>
          )}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          {total > 1 ? (
            <ComposerBanner.Count>
              {index + 1}/{total}
            </ComposerBanner.Count>
          ) : null}
          <ComposerBanner.ToggleIcon expanded={!collapsed} />
        </ComposerBanner.Actions>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ComposerBanner.Scroll>
          <ComposerBanner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
            <p className="pt-0.5 text-sm whitespace-pre-wrap text-foreground/85">{data.question}</p>
            {showOptions || course.type !== "recommended" ? (
              <div className="-ms-2 mt-1.5 sm:-ms-1.5">
                {data.options.map((option, optionIndex) => (
                  <ComposerOptionRow
                    key={option.key}
                    indicator="radio"
                    selected={selectedKey === option.key}
                    disabled={busy}
                    label={option.label}
                    description={optionDescription(option)}
                    shortcutDigit={optionIndex < 9 ? optionIndex + 1 : null}
                    className="text-start"
                    onClick={() => setPickedKey(option.key)}
                  />
                ))}
              </div>
            ) : (
              <p className="pt-1.5 text-sm text-secondary-label">
                <T>
                  Recommended:{" "}
                  <span className="text-foreground">
                    <Var>{course.optionLabel}</Var>
                  </span>
                </T>
              </p>
            )}
            {terminalOnly && selectedKey !== null ? (
              <CommandBlock command={decisionAnswerCommand(data, selectedKey)} className="my-1.5" />
            ) : terminalOnly && showOptions ? (
              <p className="py-1.5 text-xs text-secondary-label">
                <T>This chat cannot post the answer. Pick an option to get its terminal command.</T>
              </p>
            ) : (
              <div className="flex items-center gap-2 py-1.5">
                {terminalOnly ? <span className="flex-1" /> : answerStatus}
                {showOptions ? (
                  <Button
                    type="button"
                    variant={view.status === "failed" ? "ghost" : "default"}
                    size="xs"
                    disabled={busy || selectedKey === null}
                    onClick={() => {
                      if (selectedKey !== null) void send(selectedKey);
                    }}
                  >
                    {primaryLabel(gt("Answer", { $context: "verb, sends the picked option" }))}
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setShowOtherOptions(true)}
                    >
                      <T>Other options</T>
                    </Button>
                    <Button
                      type="button"
                      variant={view.status === "failed" ? "ghost" : "default"}
                      size="xs"
                      disabled={busy}
                      onClick={() => {
                        if (recommendedKey === null) return;
                        if (terminalOnly) setPickedKey(recommendedKey);
                        else void send(recommendedKey);
                      }}
                    >
                      {primaryLabel(gt("Go with it"))}
                    </Button>
                  </>
                )}
              </div>
            )}
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      </CollapsiblePanel>
    </Collapsible>
  );
});
