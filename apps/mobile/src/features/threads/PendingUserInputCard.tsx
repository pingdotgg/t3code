import { Button } from "../../components/ui/Button";
import { QuestionAttachments } from "./QuestionAttachments";
import type {
  EnvironmentId,
  ModelSelection,
  ProviderDriverKind,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useCallback, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import { cn } from "../../lib/cn";
import type { ModelOption } from "../../lib/modelOptions";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  activeCustomQuestionAnswer,
  isPendingUserInputOptionSelected,
  questionHasSubmittableAnswer,
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";

/** The model the answer runs on; its sheet opens the thread's model and reasoning settings. */
export interface PendingUserInputModelSettings {
  readonly selection: ModelSelection;
  readonly modelOption: ModelOption | null;
  readonly provider: ProviderDriverKind | undefined;
  readonly reportedSelection: ModelSelection | null;
  readonly onOpen: () => void;
}

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly modelSettings?: PendingUserInputModelSettings;
  readonly pendingUserInput: PendingUserInput;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
  readonly onOpenLink?: () => void;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    props.onOpenLink?.();
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path,
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !canRespond || isResponding;
  const setDirection = markdownProseDirection(
    props.pendingUserInput.questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );

  const questions = props.pendingUserInput.questions;
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const closeModal = () => setOpenIndex(null);
  // A settings sheet cannot present over this modal, so it opens once the modal is gone.
  const openSettingsOnDismiss = useRef(false);
  // The question the settings sheet was opened from, which reopens once that sheet is gone.
  const reopenIndex = useRef<number | null>(null);
  useFocusEffect(
    useCallback(() => {
      const index = reopenIndex.current;
      if (index === null) return;
      reopenIndex.current = null;
      // The settings sheet is still sliding away when focus returns.
      const timer = setTimeout(() => setOpenIndex(index), 350);
      return () => clearTimeout(timer);
    }, []),
  );
  const openModelSettings = () => {
    reopenIndex.current = openIndex;
    openSettingsOnDismiss.current = true;
    closeModal();
    // Android's modal has no dismiss callback; its dialog closes at once.
    if (Platform.OS === "android") {
      openSettingsOnDismiss.current = false;
      props.modelSettings?.onOpen();
    }
  };
  const openQuestion = openIndex === null ? null : (questions[openIndex] ?? null);
  const isAnswered = (question: ThreadUserInputQuestion) =>
    questionHasSubmittableAnswer(question, props.drafts[question.id]);
  const allAnswered = questions.every(isAnswered);
  const openDraft = openQuestion ? props.drafts[openQuestion.id] : undefined;
  const answerText = (question: ThreadUserInputQuestion) => {
    const draft = props.drafts[question.id];
    const resolved =
      activeCustomQuestionAnswer(question, draft) ?? resolvePendingUserInputAnswer(question, draft);
    if (resolved === null) return "";
    return (typeof resolved === "string" ? [resolved] : resolved)
      .map(
        (value) =>
          question.options.find((option) => (option.value ?? option.label.trim()) === value)
            ?.label ?? value,
      )
      .join(", ");
  };

  return (
    <>
      <View className="gap-2 py-2">
        {questions.map((question, index) => (
          <Pressable
            key={question.id}
            accessibilityRole="button"
            accessibilityLabel={question.question}
            accessibilityState={{ selected: isAnswered(question) }}
            onPress={() => setOpenIndex(index)}
            className={cn(
              "gap-1.5 rounded-[20px] border-2 bg-card-alt px-4 py-3 active:opacity-70",
              isAnswered(question) ? "border-adaptive-emerald-600-400" : "border-danger-foreground",
            )}
          >
            {isAnswered(question) ? null : (
              <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-danger-foreground">
                <T>User input needed</T>
              </Text>
            )}
            <Text
              className="font-sans text-sm leading-5 text-foreground"
              style={proseDirectionStyle(question.question, setDirection)}
            >
              {question.question.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")}
            </Text>
            {isAnswered(question) && answerText(question) !== "" ? (
              <Text
                className="font-t3-medium text-sm leading-5 text-adaptive-emerald-600-400"
                style={proseDirectionStyle(answerText(question), setDirection)}
              >
                {answerText(question)}
              </Text>
            ) : null}
          </Pressable>
        ))}
        <Button
          label={gt`Submit answers`}
          fullWidth
          tone={allAnswered ? "primary" : "secondary"}
          // The default disabled fill nearly vanishes on the thread background.
          className={allAnswered ? undefined : "bg-foreground/10"}
          disabled={!props.canOperateThread || responseDisabled || !allAnswered}
          onPress={() => void props.onSubmit()}
        />
        {props.pendingUserInput.dismissible ? (
          <Button
            label={gt`Dismiss without answering`}
            tone="text"
            fullWidth
            disabled={isResponding}
            onPress={() => void props.onDismiss()}
          />
        ) : null}
        {!props.canOperateThread ? (
          <Text className="font-sans text-xs text-foreground-tertiary">
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
      </View>
      <Modal
        visible={openQuestion !== null}
        animationType="slide"
        presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"}
        onRequestClose={closeModal}
        onDismiss={() => {
          if (!openSettingsOnDismiss.current) return;
          openSettingsOnDismiss.current = false;
          props.modelSettings?.onOpen();
        }}
      >
        {/* A Modal is its own native hierarchy, so it measures its own safe area. */}
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 bg-screen">
            <KeyboardAvoidingView behavior="padding" className="flex-1">
              <SafeAreaView style={{ flex: 1 }}>
                <View className="m-3 flex-1 gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
                  <View className="flex-row items-start gap-2">
                    <View className="flex-1 gap-2.5">
                      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
                        <T>User input needed</T>
                      </Text>
                      <Text className="font-t3-bold text-lg text-foreground">
                        <T>Fill in the pending answers</T>
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Collapse user input`}
                      onPress={closeModal}
                      className="h-8 w-8 items-center justify-center rounded-full bg-subtle-strong"
                    >
                      <SymbolView
                        name="chevron.down"
                        size={13}
                        tintColorClassName={"accent-icon-subtle"}
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                  {openQuestion ? (
                    <QuestionAttachments
                      key={`${props.pendingUserInput.requestId}:${openQuestion.id}`}
                      requestId={props.pendingUserInput.requestId}
                      question={openQuestion}
                      questions={props.pendingUserInput.questions}
                      disabled={responseDisabled}
                      trailing={
                        props.modelSettings ? (
                          <ComposerModelControl
                            size="large"
                            showChevron={false}
                            modelOption={props.modelSettings.modelOption}
                            selection={props.modelSettings.selection}
                            provider={props.modelSettings.provider}
                            reportedSelection={props.modelSettings.reportedSelection}
                            prompt=""
                            surfaceClassName="border-card-alt"
                            disabled={!props.canOperateThread || responseDisabled}
                            onPress={openModelSettings}
                          />
                        ) : undefined
                      }
                      value={
                        openDraft?.retainedCustomAnswer && !openDraft.customAnswer
                          ? openDraft.retainedCustomAnswer
                          : (openDraft?.customAnswer ?? "")
                      }
                      onChangeText={(value) =>
                        props.onChangeCustomAnswer(
                          props.pendingUserInput.requestId,
                          openQuestion.id,
                          value,
                        )
                      }
                    >
                      {({ field, toolbar }) => (
                        <>
                          <ScrollView
                            bounces={false}
                            className="min-h-0 flex-1"
                            contentContainerClassName="gap-2.5 pb-1"
                            keyboardShouldPersistTaps="handled"
                            nestedScrollEnabled
                            showsVerticalScrollIndicator
                          >
                            {!canRespond ? (
                              <Text className="font-sans text-sm leading-5 text-foreground-muted">
                                <T>
                                  The provider process for this request is no longer available.
                                  Interrupt or restart the run to continue.
                                </T>
                              </Text>
                            ) : null}
                            {(openQuestion ? [openQuestion] : []).map((question) => {
                              const draft = props.drafts[question.id];
                              return (
                                <View key={question.id} className="gap-2 pt-1">
                                  <Text
                                    className="font-t3-bold text-xs uppercase tracking-[1px] text-foreground-muted"
                                    style={proseDirectionStyle(question.header, setDirection)}
                                  >
                                    {question.header}
                                  </Text>
                                  <QuestionText
                                    markdown={question.question}
                                    environmentId={props.environmentId}
                                    threadId={props.threadId}
                                    workspaceRoot={props.workspaceRoot}
                                    setDirection={setDirection}
                                    preserveSoftBreaks
                                    onOpenLink={closeModal}
                                  />
                                  <View className="gap-2">
                                    {question.options.map((option) => {
                                      const optionValue = option.value ?? option.label.trim();
                                      const selected = isPendingUserInputOptionSelected(
                                        question,
                                        draft,
                                        optionValue,
                                      );
                                      const description =
                                        option.description !== option.label
                                          ? option.description
                                          : undefined;
                                      return (
                                        <View key={optionValue} className="gap-1.5">
                                          <Pressable
                                            accessibilityRole={
                                              question.multiSelect ? "checkbox" : "radio"
                                            }
                                            accessibilityState={{
                                              checked: selected,
                                              disabled: responseDisabled,
                                            }}
                                            disabled={responseDisabled}
                                            className={cn(
                                              "min-h-12 w-full rounded-2xl border px-3.5 py-3",
                                              selected
                                                ? "border-primary bg-primary/10"
                                                : "border-border bg-input",
                                            )}
                                            onPress={() =>
                                              props.onSelectOption(
                                                props.pendingUserInput.requestId,
                                                question,
                                                optionValue,
                                              )
                                            }
                                          >
                                            <View className="min-w-0 flex-1 gap-0.5">
                                              <Text
                                                className={cn(
                                                  "font-t3-bold text-sm",
                                                  selected
                                                    ? "text-foreground"
                                                    : "text-foreground-secondary",
                                                )}
                                                style={proseDirectionStyle(
                                                  option.label,
                                                  setDirection,
                                                )}
                                              >
                                                {option.label}
                                              </Text>
                                              {description ? (
                                                <Text
                                                  className="font-sans text-sm leading-5 text-foreground-muted"
                                                  style={proseDirectionStyle(
                                                    description,
                                                    setDirection,
                                                  )}
                                                >
                                                  {description}
                                                </Text>
                                              ) : null}
                                            </View>
                                          </Pressable>
                                          {option.preview ? (
                                            <View className="px-3.5">
                                              <QuestionText
                                                markdown={option.preview}
                                                environmentId={props.environmentId}
                                                threadId={props.threadId}
                                                workspaceRoot={props.workspaceRoot}
                                                setDirection={setDirection}
                                                preserveSoftBreaks
                                                onOpenLink={closeModal}
                                              />
                                            </View>
                                          ) : null}
                                        </View>
                                      );
                                    })}
                                  </View>
                                </View>
                              );
                            })}
                            {openQuestion.allowCustomAnswer !== false ? field : null}
                          </ScrollView>
                          {toolbar}
                        </>
                      )}
                    </QuestionAttachments>
                  ) : null}
                  <Button
                    label={gt`Save answer`}
                    fullWidth
                    tone={openQuestion && isAnswered(openQuestion) ? "primary" : "secondary"}
                    disabled={!openQuestion || !isAnswered(openQuestion)}
                    onPress={closeModal}
                  />
                </View>
              </SafeAreaView>
            </KeyboardAvoidingView>
          </View>
        </SafeAreaProvider>
      </Modal>
    </>
  );
}
