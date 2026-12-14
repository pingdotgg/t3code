import { ForkQuestionLater } from "./ForkQuestionSnooze.tsx"; // fork: inbox
import { ForkInboxSignIn } from "./ForkInboxSignIn.tsx"; // fork: inbox
import { useAtomValue } from "@effect/atom-react";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import {
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import type { ProviderApprovalOption, ScopedThreadRef } from "@t3tools/contracts";
import { msg, plural, part as gtPart } from "gt-i18n";
import { isLiquidGlassSupported } from "nitro-ui-glass";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  dismissUserInput,
  respondingRequestsAtom,
  respondToApproval,
  selectUserInputOption,
  setUserInputCustomAnswer,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useScreenSize } from "./embedWidth.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const NOOP_SELECT = () => {};

const NO_LONGER_AVAILABLE = msg(
  "The provider process for this request is no longer available. Interrupt or restart the run to continue.",
);

export function Card(props: { readonly children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1 }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {props.children}
    </View>
  );
}

export function Eyebrow(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={11} fontWeight="bold" color={theme.secondary}>
      {props.children.toUpperCase()}
    </Text>
  );
}

/** An answered request: a glyph and its one-line outcome. */
export function RequestOutcome(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        minHeight: 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
      }}
    >
      <Icon name={props.icon} size={13} color={theme.iconSubtle} />
      <Text fontSize={14} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {props.label}
      </Text>
    </View>
  );
  return props.onPress === undefined ? row : <Pressable onPress={props.onPress}>{row}</Pressable>;
}

export function RequestTitle(props: { readonly title: string; readonly detail?: string }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 4 }}>
      <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
        {props.title}
      </Text>
      {props.detail?.trim() ? (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {props.detail}
        </Text>
      ) : null}
    </View>
  );
}

export function RequestError(props: { readonly message: string | null }) {
  const theme = useTheme();
  return props.message === null ? null : (
    <Text fontSize={14} color={theme.danger}>
      {props.message}
    </Text>
  );
}

export function RequestNote(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} lineHeight={17} color={theme.muted}>
      {props.children}
    </Text>
  );
}

/** A single-line field in a request card or sheet. Its text is the caller's to keep. */
export function RequestField(props: {
  readonly placeholder: string;
  readonly defaultValue?: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <TextInput
      placeholder={props.placeholder}
      defaultValue={props.defaultValue ?? ""}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) => (props.editable ? edit.proposedText : edit.text)}
      layout={{
        height: 48,
        paddingLeft: 14,
        paddingRight: 14,
        borderWidth: 1,
      }}
      style={{
        background: theme.inputBackground,
        cornerRadius: 16,
        borderColor: theme.inputBorder,
      }}
    />
  );
}

/** apps/mobile's PendingApprovalCard: what the agent asks to do and the provider's choices. */
export function PendingApprovalCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { approval } = props;
  const responding = useAtomValue(respondingRequestsAtom)[approval.requestId] === true;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const options: ReadonlyArray<ProviderApprovalOption> = approval.options ?? [
    { decision: "accept", label: m(msg("Allow once")) },
    { decision: "acceptForSession", label: m(msg("Allow session")) },
    {
      decision: "decline",
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = approval.responseCapability === "live";
  const { pushHooks } = approval;
  const detail = !pushHooks && approval.detail ? approvalTextParts(approval.detail) : null;
  const detailText = (parts: ReadonlyArray<{ readonly text: string }>) =>
    parts.map((part) => part.text).join("");
  return (
    <Card>
      <Eyebrow>{m(msg("Approval needed"))}</Eyebrow>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
        {pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : (approval.appName ?? approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View layout={{ gap: 6 }}>
          {pushHooksApprovalRows(pushHooks, m).map((row) => (
            <View key={`${row.label}:${row.code}`} layout={{ gap: 2 }}>
              <Text fontSize={12} color={theme.muted}>
                {row.label}
              </Text>
              <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                {row.name ? `${row.name}  ${row.code}` : row.code}
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll text={detailText(detail.parts)} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
                {m(
                  msg`${plural({ count: detail.hiddenLength }, { one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString() }} character in the middle is not shown.`, other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString() }} characters in the middle are not shown.` })} The text ends with:`,
                )}
              </Text>
              <ApprovalTextScroll text={detailText(detail.tail)} />
            </>
          ) : null}
        </>
      ) : null}
      {approval.reason ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {approval.reason}
        </Text>
      ) : null}
      {approval.fullAccessOverride ? (
        <Pressable onPress={() => setExplanationOpen((open) => !open)} layout={{ gap: 4 }}>
          <Text fontSize={12} fontWeight="bold" color={theme.secondary}>
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text fontSize={12} lineHeight={18} color={theme.muted}>
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      {warning ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {warning}
        </Text>
      ) : null}
      <View layout={{ gap: 8 }}>
        {options.map((option) => (
          <Button
            key={option.decision}
            label={option.label}
            tone={
              option.decision === "accept"
                ? "primary"
                : option.decision === "decline"
                  ? "danger"
                  : "secondary"
            }
            disabled={!canRespond || responding || !props.canOperate}
            onPress={() =>
              void respondToApproval(props.threadRef, approval.requestId, option.decision)
            }
            fullWidth
          />
        ))}
      </View>
      {props.canOperate ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection cannot respond to approvals."))}
        </Text>
      )}
    </Card>
  );
}

function ApprovalTextScroll(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, maxHeight: 160 }}
    >
      <ScrollViewContent>
        <Text fontSize={14} lineHeight={20} color={theme.secondary}>
          {props.text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

export function StopOverlay(props: { readonly onStop: () => void }) {
  const m = useMessages();
  return (
    <MenuOverlay
      items={[]}
      onSelect={NOOP_SELECT}
      accessibilityTitle={m(msg({ context: "verb, button" })`Stop`)}
      onPress={props.onStop}
    />
  );
}

/**
 * apps/mobile's PendingUserInputCard: the agent's questions with their options and a written
 * answer, collapsible to a bar so the thread stays readable while the user thinks.
 */
export function PendingUserInputCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
  readonly onStop: (() => void) | null;
  readonly composerShowsStop: boolean;
  readonly onBackToChat?: (() => void) | undefined; // fork: inbox
  readonly inline?: boolean; // fork: inbox
  readonly task?: {
    // fork: inbox
    readonly busy: boolean;
    readonly submit: (answers: Record<string, string | readonly string[]>) => void;
    readonly dismiss: () => void;
    readonly footer: React.ReactNode;
  };
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request } = props;
  const [collapsed, setCollapsed] = useState(false);
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const responding =
    useAtomValue(respondingRequestsAtom)[request.requestId] === true || props.task?.busy === true;
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !canRespond || responding;
  const stop = props.onStop ? (
    <View
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      style={collapsed ? undefined : { background: theme.dangerBackground, cornerRadius: 22 }}
    >
      <Icon name="stop.fill" size={13} color={theme.danger} />
      {props.canOperate ? <StopOverlay onStop={props.onStop} /> : null}
    </View>
  ) : null;

  if (collapsed) {
    const count = request.questions.length;
    return (
      <View
        layout={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}
      >
        <View
          layout={{ flexShrink: 1 }}
          style={
            isLiquidGlassSupported ? undefined : { background: theme.groupedCard, cornerRadius: 22 }
          }
        >
          <GlassSurface
            cornerRadius={22}
            interactive
            layout={{
              height: 44,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
            }}
          >
            <Text
              fontSize={13}
              fontWeight="medium"
              color={theme.foreground}
              layout={{ flexShrink: 1 }}
            >
              {m(
                msg`${plural({ count }, { one: gtPart`${{ count }} question`, other: gtPart`${{ count }} questions` })}`,
              )}
            </Text>
            <Icon name="chevron.up" size={12} color={theme.icon} />
          </GlassSurface>
          <MenuOverlay
            items={[]}
            onSelect={NOOP_SELECT}
            accessibilityTitle={m(
              msg`${plural({ count }, { one: gtPart`Expand user input, ${{ count }} question`, other: gtPart`Expand user input, ${{ count }} questions` })}`,
            )}
            onPress={() => setCollapsed(false)}
          />
        </View>
        {props.composerShowsStop ? null : stop}
      </View>
    );
  }

  return (
    <ScreenBoundCard>
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent layout={{ gap: 10 }}>
          {request.questions.map((question) => {
            const draft = drafts[question.id];
            const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
            return (
              <View key={question.id} layout={{ gap: 8, paddingTop: 4 }}>
                {/* fork: inbox — show context with its question */}
                <MessageMarkdown
                  threadRef={props.threadRef}
                  text={
                    question.forkContext
                      ? question.question + "\n\n" + question.forkContext
                      : question.question
                  }
                />
                {question.forkSignInInstanceId && (
                  <ForkInboxSignIn
                    threadRef={props.threadRef}
                    requestId={request.requestId}
                    questionId={question.id}
                    instanceId={question.forkSignInInstanceId}
                  />
                )}
                {!question.forkContext &&
                question.header.trim() &&
                question.header.trim() !== question.question.trim() ? (
                  <Text fontSize={14} fontWeight="medium" color={theme.secondary}>
                    {question.header}
                  </Text>
                ) : null}
                {hint ? (
                  <Text fontSize={14} color={theme.secondary}>
                    {hint}
                  </Text>
                ) : null}
                <GroupedSection>
                  {question.options.map((option) => {
                    const value = option.value ?? option.label.trim();
                    const selected = isPendingUserInputOptionSelected(question, draft, value);
                    const description =
                      option.description !== option.label ? option.description : undefined;
                    const title = [option.label, description].filter(Boolean).join(", ");
                    const selection = selected
                      ? m(msg`${{ title }} (selected)`)
                      : m(msg`${{ title }} (not selected)`);
                    return (
                      <View key={value}>
                        <View
                          layout={{
                            flexDirection: "row",
                            alignItems: "center",
                            minHeight: 56,
                            gap: 12,
                            paddingLeft: 16,
                            paddingRight: 16,
                            paddingTop: 12,
                            paddingBottom: 12,
                          }}
                          style={{ opacity: disabled ? 0.45 : 1 }}
                        >
                          <View layout={{ flex: 1, gap: 2 }}>
                            <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                              {option.label}
                            </Text>
                            {description ? (
                              <Text
                                fontSize={14}
                                lineHeight={20}
                                color={theme.secondary}
                                numberOfLines={0}
                              >
                                {description}
                              </Text>
                            ) : null}
                          </View>
                          <View layout={{ width: 24, alignItems: "center" }}>
                            {selected ? (
                              <Icon name="checkmark" size={18} color={theme.primaryText} />
                            ) : null}
                          </View>
                          {disabled ? null : (
                            <MenuOverlay
                              items={[]}
                              onSelect={NOOP_SELECT}
                              accessibilityTitle={hint ? [selection, hint].join(". ") : selection}
                              onPress={() =>
                                selectUserInputOption(props.threadRef, request, question, value)
                              }
                            />
                          )}
                        </View>
                        {option.preview ? (
                          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
                            <MessageMarkdown threadRef={props.threadRef} text={option.preview} />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </GroupedSection>
                {question.allowCustomAnswer !== false ? (
                  <TextInput
                    multiline
                    defaultValue={draft?.customAnswer ?? ""}
                    placeholder={m(msg("Or type a custom answer"))}
                    onTextChanged={(change) =>
                      setUserInputCustomAnswer(props.threadRef, request, question, change.text)
                    }
                    layout={{
                      minHeight: 48,
                      maxHeight: 140,
                      height: undefined,
                      paddingLeft: 14,
                      paddingRight: 14,
                      paddingTop: 12,
                      paddingBottom: 12,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.inputBackground,
                      cornerRadius: 16,
                      borderColor: theme.inputBorder,
                    }}
                  />
                ) : null}
              </View>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        {!props.inline && (
          <View
            layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            style={{ background: theme.subtle, cornerRadius: 22 }}
          >
            <Icon name="chevron.down" size={16} color={theme.icon} />
            <MenuOverlay
              items={[]}
              onSelect={NOOP_SELECT}
              accessibilityTitle={
                props.onBackToChat ? m(msg("Back to chat")) : m(msg("Collapse user input"))
              }
              onPress={props.onBackToChat ?? (() => setCollapsed(true))}
            />
          </View>
        )}
        <View layout={{ flex: 1 }}>
          <Button
            label={m(msg("Submit answers"))}
            fullWidth
            tone={answers ? "primary" : "secondary"}
            disabled={!props.canOperate || disabled || answers === null}
            onPress={() =>
              props.task
                ? answers && props.task.submit(answers)
                : void submitUserInput(props.threadRef, request)
            }
          />
        </View>
        {stop}
      </View>
      {/* fork: inbox */}
      {(request.dismissible || request.questions[0]?.forkRevision !== undefined) && (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {request.questions[0]?.forkRevision !== undefined && (
            <ForkQuestionLater
              threadRef={props.threadRef}
              request={request}
              disabled={!props.canOperate || disabled}
              onBack={props.onBackToChat}
            />
          )}
          {request.dismissible ? (
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg("Dismiss without answering"))}
                tone="text"
                fullWidth
                disabled={!props.canOperate || responding}
                onPress={() =>
                  props.task
                    ? props.task.dismiss()
                    : void dismissUserInput(props.threadRef, request)
                }
              />
            </View>
          ) : null}
        </View>
      )}
      {props.task?.footer}
      {props.canOperate ? null : (
        <Text fontSize={12} color={theme.tertiary}>
          {m(msg("This connection cannot submit answers."))}
        </Text>
      )}
    </ScreenBoundCard>
  );
}

// The composer pill at its largest, its bottom gutter, and the gaps around the card.
const COMPOSER_RESERVE = 96;
const MIN_CARD_HEIGHT = 200;

/**
 * A Card that stops below the navigation bar instead of growing under it. Reads the top inset
 * here so the nav bar's per-frame minimize animation re-renders only this wrapper.
 */
function ScreenBoundCard(props: { readonly children: React.ReactNode }) {
  const theme = useTheme();
  const { height } = useScreenSize();
  const insets = useSafeArea("top", "bottom");
  const maxHeight = Math.max(
    MIN_CARD_HEIGHT,
    height - insets.top - insets.bottom - COMPOSER_RESERVE,
  );
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1, maxHeight }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {props.children}
    </View>
  );
}
