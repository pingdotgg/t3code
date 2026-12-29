import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ChildThreadApproval,
  type ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { ScrollView, TextInput, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  childThreadApprovalsAtom,
  childThreadUserInputsAtom,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PendingApprovalCard } from "./PendingApprovalCard";

function ChildApproval({ entry }: { entry: ChildThreadApproval }) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <View className="mx-3.5 my-2 gap-2">
      <AppText className="font-t3-bold text-sm text-foreground">
        <T>
          Approval from <Var>{entry.title}</Var>
        </T>
      </AppText>
      <PendingApprovalCard
        environmentId={entry.thread.environmentId}
        canOperateThread={canRespond}
        approval={entry.approval}
        respondingApprovalId={responding ? entry.approval.requestId : null}
        onRespond={async (requestId, decision) => {
          if (!canRespond || responding) return;
          setResponding(true);
          setError(null);
          const result = await respond({
            environmentId: entry.thread.environmentId,
            input: { threadId: entry.thread.threadId, requestId, decision },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            setError(
              failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
            );
          }
          setResponding(false);
          return result;
        }}
      />
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

function ChildUserInput({ entry }: { entry: ChildThreadUserInput }) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(entry.userInput.questions, {}),
  );
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { userInput } = entry;
  const canSubmitCapability = userInput.responseCapability !== "not_resumable";
  const answers = buildPendingUserInputAnswers(userInput.questions, drafts);

  const handleSubmit = async () => {
    if (!canRespond || !canSubmitCapability || responding || answers === null) return;
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId: userInput.requestId,
        answers,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to submit answer.`);
    }
    setResponding(false);
  };

  return (
    <View className="mx-3.5 my-2 gap-2 rounded-2xl border border-border bg-card p-3.5">
      <AppText className="font-t3-bold text-sm text-foreground">
        <T>
          Question from <Var>{entry.title}</Var>
        </T>
      </AppText>
      {userInput.questions.map((question) => {
        const draft = drafts[question.id];
        return (
          <View key={question.id} className="gap-2">
            <AppText className="font-sans text-sm text-foreground">{question.question}</AppText>
            {question.options.length > 0 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {question.options.map((option) => {
                  const value = option.value ?? option.label;
                  const selected = isPendingUserInputOptionSelected(question, draft, value);
                  return (
                    <Button
                      key={value}
                      label={option.label}
                      tone={selected ? "primary" : "secondary"}
                      disabled={!canRespond || !canSubmitCapability || responding}
                      onPress={() =>
                        setDrafts((current) => ({
                          ...current,
                          [question.id]: togglePendingUserInputOptionSelection(
                            question,
                            current[question.id],
                            value,
                          ),
                        }))
                      }
                    />
                  );
                })}
              </View>
            ) : null}
            {question.allowCustomAnswer !== false ? (
              <TextInput
                value={draft?.customAnswer ?? ""}
                editable={canRespond && canSubmitCapability && !responding}
                placeholder={gt`Write a custom answer...`}
                onChangeText={(customAnswer) =>
                  setDrafts((current) => ({
                    ...current,
                    [question.id]: setPendingUserInputCustomAnswer(
                      question,
                      current[question.id],
                      customAnswer,
                    ),
                  }))
                }
                className="rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground"
              />
            ) : null}
          </View>
        );
      })}
      {!canSubmitCapability ? (
        <AppText className="font-sans text-xs text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </AppText>
      ) : null}
      <Button
        label={responding ? gt`Sending...` : gt`Submit`}
        tone="primary"
        disabled={!canRespond || !canSubmitCapability || responding || answers === null}
        loading={responding}
        onPress={() => void handleSubmit()}
      />
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

export function ChildThreadApprovals({
  threadRef,
  maxHeight,
}: {
  threadRef: ScopedThreadRef | null;
  maxHeight: DerivedValue<number>;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const userInputs = useAtomValue(childThreadUserInputsAtom(threadRef));
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(320, maxHeight.value / 2) }));
  if (approvals.length === 0 && userInputs.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="overflow-hidden">
      <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ flexShrink: 1 }}>
        {approvals.map((entry) => (
          <ChildApproval
            key={JSON.stringify([
              "approval",
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.approval.requestId,
            ])}
            entry={entry}
          />
        ))}
        {userInputs.map((entry) => (
          <ChildUserInput
            key={JSON.stringify([
              "user_input",
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.userInput.requestId,
            ])}
            entry={entry}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}
