import { useAtomValue } from "@effect/atom-react";
import {
  buildCoordinatorFeedbackMessage,
  pipelineFeedbackRoutes,
  stepName,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  MessageId,
  PipelineRunId,
  PipelineStepId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { msg, part, plural } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { usePipelineRun } from "../../state/pipelineRuns.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { QuoteBlock } from "./PipelineRunSheet.tsx";

type Target = "coordinator" | number;

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

function lengthValidationMessage(text: string, resolve: MessageResolver): string | null {
  const excess = text.length - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excess <= 0) return null;
  const limit = PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US");
  const shown = excess.toLocaleString("en-US");
  return resolve(
    msg`${plural(
      { count: excess },
      {
        one: part`Feedback is ${{ excess: shown }} character over the ${{ limit }}-character limit. Shorten it before sending.`,
        other: part`Feedback is ${{ excess: shown }} characters over the ${{ limit }}-character limit. Shorten it before sending.`,
      },
    )}`,
  );
}

/**
 * apps/mobile's PipelineFeedbackSheet: feedback to an earlier step of a run, or to its
 * coordinator, which decides which step to revise. A quote names the message it is about.
 */
export function PipelineFeedbackSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PipelineFeedback"];
  const { environmentId } = params;
  const { run, error } = usePipelineRun(environmentId, PipelineRunId.make(params.runId));
  const canRevise = useAtomValue(
    serverEnvironment.revisePipelineStep.permissionAtom(environmentId),
  );
  const fixedStep = params.stepIndex;
  const chooserVisible = fixedStep === undefined;
  const [selected, setSelected] = useState<Target>("coordinator");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);

  const target: Target = fixedStep ?? selected;
  const options = run === null ? [] : pipelineFeedbackRoutes(run, m);
  const trimmed = note.trim();
  const coordinatorText = (() => {
    if (run === null || target !== "coordinator") return null;
    const sourceIndex = run.steps.findIndex((step) => step.stepId === params.sourceStepId);
    const sourceName = sourceIndex < 0 ? "this step" : stepName(run, sourceIndex);
    const sourceThreadId = params.sourceThreadId ?? run.steps[sourceIndex]?.childThreadId ?? null;
    return buildCoordinatorFeedbackMessage({
      quote: params.quote ?? "",
      sourceStepName: sourceName,
      sourceStepLink:
        sourceThreadId === null
          ? sourceName
          : formatThreadLink({ environmentId, threadId: ThreadId.make(sourceThreadId) }),
      note: trimmed,
    });
  })();
  const lengthMessage = lengthValidationMessage(coordinatorText ?? trimmed, m);
  const canSend =
    run !== null &&
    trimmed.length > 0 &&
    lengthMessage === null &&
    !sending &&
    (target === "coordinator" || canRevise);

  const deliver = async () => {
    if (run === null) return;
    if (coordinatorText !== null) {
      const parent = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({ environmentId, threadId: run.parentThreadId }),
      );
      if (parent === null || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        void showAlert(
          mNow(msg("Could not send feedback")),
          mNow(msg("You cannot message this pipeline.")),
        );
        return;
      }
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId,
          input: {
            threadId: run.parentThreadId,
            message: {
              messageId: MessageId.make(randomUUID()),
              role: "user",
              text: coordinatorText,
              attachments: [],
            },
            runtimeMode: parent.runtimeMode,
            interactionMode: parent.interactionMode,
            dispatchMode: "start",
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        navigation.replace("PipelineCoordinator", {
          environmentId,
          threadId: run.parentThreadId,
          title: run.definition.name,
          subtitle: "",
        });
      } else if (!isAtomCommandInterrupted(result)) {
        void showAlert(
          mNow(msg("Could not send feedback")),
          String(squashAtomCommandFailure(result)),
        );
      }
      return;
    }
    if (target === "coordinator") return;
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.revisePipelineStep,
      {
        environmentId,
        input: {
          runId: run.id,
          stepIndex: target,
          feedback: trimmed,
          ...(params.quote ? { quote: params.quote } : {}),
          ...(params.sourceStepId
            ? { sourceStepId: PipelineStepId.make(params.sourceStepId) }
            : {}),
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      const revisedThreadId = run.steps[target]?.childThreadId ?? null;
      const title = mNow(msg("Feedback sent"));
      const message = mNow(
        msg`${{ step: stepName(run, target, mNow) }} is revising. Later steps redo their work after it.`,
      );
      if (revisedThreadId === null) {
        navigation.goBack();
        void showAlert(title, message);
        return;
      }
      const choice = await showAlert(title, message, [
        { title: mNow(msg("Done")), style: "cancel" },
        { title: mNow(msg("Open step")) },
      ]);
      if (choice === 1) {
        navigation.replace("Thread", {
          environmentId,
          threadId: revisedThreadId,
          title: "",
          subtitle: "",
        });
      } else {
        navigation.goBack();
      }
    } else if (!isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg("Could not send feedback")),
        String(squashAtomCommandFailure(result)),
      );
    }
  };

  const send = async () => {
    if (!canSend || inFlight.current) return;
    inFlight.current = true;
    dismissKeyboard();
    setSending(true);
    await deliver();
    inFlight.current = false;
    setSending(false);
  };

  const targetName =
    typeof target === "number" && run !== null
      ? `${target + 1}. ${stepName(run, target, m)}`
      : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar title={{ text: m(msg("Send feedback")) }} />
      <ScrollPage
        gap={20}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {params.quote ? (
          <QuoteBlock key="quote">
            <Text fontSize={12} fontWeight="medium" color={theme.muted}>
              {m(msg("Quoted"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={8}>
              {params.quote}
            </Text>
          </QuoteBlock>
        ) : null}
        {run === null ? (
          <Text key="loading" fontSize={14} color={theme.muted}>
            {error ?? m(msg("Loading pipeline…"))}
          </Text>
        ) : null}
        {targetName !== null && !chooserVisible ? (
          <Text key="target" fontSize={14} color={theme.secondary}>
            {m(msg`To step ${{ targetName }}`)}
          </Text>
        ) : null}
        <View key="note" layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Your feedback"))}
          </Text>
          <View
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
            style={{ background: theme.groupedCard, cornerRadius: 16 }}
          >
            <TextInput
              ref={focusOnMount}
              multiline
              defaultValue=""
              placeholder={m(msg("What should change?"))}
              onTextChanged={(change) => setNote(change.text)}
              layout={{ minHeight: 96 }}
            />
          </View>
          {lengthMessage === null ? null : (
            <Text fontSize={12} color={theme.danger} numberOfLines={0}>
              {lengthMessage}
            </Text>
          )}
        </View>
        {chooserVisible ? (
          <View key="routes" layout={{ gap: 4 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg("Send to"))}
            </Text>
            <RouteRow
              label={m(msg("Coordinator decides"))}
              hint={m(msg("The coordinator picks which step to revise."))}
              selected={target === "coordinator"}
              onPress={() => setSelected("coordinator")}
            />
            {options.map((option) => (
              <RouteRow
                key={option.stepIndex}
                label={`${option.stepIndex + 1}. ${option.name}`}
                hint={option.hint}
                disabled={option.disabled || !canRevise}
                selected={target === option.stepIndex}
                onPress={() => setSelected(option.stepIndex)}
              />
            ))}
          </View>
        ) : null}
        {target !== "coordinator" ? (
          <Text key="later" fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(
              msg(
                "Later steps redo their work after this feedback. A later step that is running is stopped.",
              ),
            )}
          </Text>
        ) : null}
        <Button
          key="send"
          fullWidth
          tone="primary"
          label={m(msg({ context: "button, sends feedback" })`Send`)}
          disabled={!canSend}
          onPress={() => void send()}
        />
      </ScrollPage>
    </View>
  );
}

function RouteRow(props: {
  readonly label: string;
  readonly hint: string | null;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={() => {
        if (!disabled) props.onPress();
      }}
      layout={{
        minHeight: 48,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingTop: 8,
        paddingBottom: 8,
      }}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <View
        layout={{
          width: 20,
          height: 20,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: props.selected ? 0 : 1,
        }}
        style={{
          background: props.selected ? theme.primary : undefined,
          borderColor: theme.inputBorder,
          cornerRadius: 10,
        }}
      >
        {props.selected ? (
          <Icon name="checkmark" size={12} color={theme.primaryForeground} />
        ) : null}
      </View>
      <View layout={{ flex: 1, minWidth: 0 }}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
        >
          {props.label}
        </Text>
        {props.hint ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {props.hint}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
