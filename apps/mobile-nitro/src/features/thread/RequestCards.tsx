import { useAtomValue } from "@effect/atom-react";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import {
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { textDirection, withTextDirectionMark } from "@t3tools/shared/textDirection";
import { msg, plural, part as gtPart } from "gt-i18n";
import { isLiquidGlassSupported } from "nitro-ui-glass";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  View,
  type ViewRef,
} from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/server.ts";
import {
  cancelQueuedRequest,
  dismissUserInput,
  respondingRequestsAtom,
  respondToApproval,
  selectUserInputOption,
  setUserInputCustomAnswer,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useScreenSize } from "./embedWidth.ts";
import { MarkdownImageLayoutContext, MessageMarkdown } from "./MessageMarkdown.tsx";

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

// A label aligns to the layout's direction, not its text's; every interface language is left to right.
const textAlignOf = (text: string) => (textDirection(text) === "rtl" ? "end" : undefined);

// Room for the lifted preview's rounded corners, taken back so the card's layout stays the same.
// No more than the 6pt gap under the Open button, whose taps it would take.
const COPY_LINK_LAYOUT = { padding: 6, margin: -6 } as const;

/** Long press copies a link its text shows: Nitro's Text cannot be selected. No links, no menu. */
export function CopyLinkMenu(props: {
  readonly links: () => ReadonlyArray<string>;
  readonly children: React.ReactNode;
}) {
  return (
    <ContextMenu
      items={() =>
        props.links().map((link, _index, links) => ({
          id: link,
          title: mNow(msg("Copy link")),
          systemImage: "link",
          ...(links.length > 1 ? { subtitle: link } : {}),
        }))
      }
      onSelect={copyText}
      layout={COPY_LINK_LAYOUT}
    >
      {props.children}
    </ContextMenu>
  );
}

export function RequestTitle(props: {
  readonly title: string;
  readonly detail?: string;
  /** The links in `detail` that a long press on it offers to copy. */
  readonly detailLinks?: () => ReadonlyArray<string>;
  readonly singleLine?: boolean;
}) {
  const theme = useTheme();
  const detail = props.detail?.trim() ? (
    <Text fontSize={14} lineHeight={20} color={theme.muted} textAlign={textAlignOf(props.detail)}>
      {withTextDirectionMark(props.detail)}
    </Text>
  ) : null;
  return (
    <View layout={{ gap: 4 }}>
      <Text
        fontSize={16}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={props.singleLine ? 1 : 0}
        textAlign={textAlignOf(props.title)}
      >
        {withTextDirectionMark(props.title)}
      </Text>
      {detail !== null && props.detailLinks !== undefined ? (
        <CopyLinkMenu links={props.detailLinks}>{detail}</CopyLinkMenu>
      ) : (
        detail
      )}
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
  /** What to do about an approval nobody can answer any more. */
  readonly staleNote?: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { approval } = props;
  const canRememberApproval = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const operateDenied = useEnvironmentScopeDenied(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canSubmit = props.canOperate || !operateDenied;
  const queuedResponse =
    useAtomValue(threadEnvironment.queuedRequestsAtom(props.threadRef.environmentId)).find(
      (entry) =>
        entry.threadId === props.threadRef.threadId && entry.requestId === approval.requestId,
    ) ?? null;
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
                  msg`${plural({ count: detail.hiddenLength }, { one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`, other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.` })} The text ends with:`,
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
          {props.staleNote ?? m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      {warning ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {warning}
        </Text>
      ) : null}
      {queuedResponse ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 14,
            paddingRight: 10,
            paddingTop: 10,
            paddingBottom: 10,
          }}
          style={{ background: theme.subtle, cornerRadius: 16 }}
        >
          <Text fontSize={14} fontWeight="medium" color={theme.secondary} layout={{ flex: 1 }}>
            {m(msg("Queued to send on reconnect"))}
          </Text>
          {queuedResponse.attempted !== true ? (
            <Button
              label={m(msg("Cancel"))}
              tone="text"
              onPress={() => void cancelQueuedRequest(props.threadRef, approval.requestId)}
            />
          ) : null}
        </View>
      ) : (
        <View layout={{ gap: 8 }}>
          {options
            .filter((option) => option.scope !== "project" || canRememberApproval)
            .map((option) => (
              <Button
                key={option.decision}
                label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
                tone={
                  option.decision === "accept"
                    ? "primary"
                    : option.decision === "decline"
                      ? "danger"
                      : "secondary"
                }
                disabled={!canRespond || responding || !canSubmit}
                onPress={() =>
                  void respondToApproval(props.threadRef, approval.requestId, option.decision)
                }
                fullWidth
              />
            ))}
        </View>
      )}
      {canSubmit ? null : (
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
  /** Set where a header above the card already folds it away and dismisses it. */
  readonly embedded?: boolean;
  /** What to do about a question nobody can answer any more. */
  readonly staleNote?: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request } = props;
  const [collapsed, setCollapsed] = useState(false);
  const footer = useRef<ViewRef>(null);
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const responding = useAtomValue(respondingRequestsAtom)[request.requestId] === true;
  const operateDenied = useEnvironmentScopeDenied(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canSubmit = props.canOperate || !operateDenied;
  const queuedResponse =
    useAtomValue(threadEnvironment.queuedRequestsAtom(props.threadRef.environmentId)).find(
      (entry) =>
        entry.threadId === props.threadRef.threadId && entry.requestId === request.requestId,
    ) ?? null;
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !canRespond || responding || queuedResponse !== null;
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
    <ScreenBoundCard reserve={props.embedded ? EMBEDDED_RESERVE : COMPOSER_RESERVE}>
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {props.staleNote ?? m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent layout={{ gap: 10 }}>
          {request.questions.map((question, index) => {
            const draft = drafts[question.id];
            const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
            return (
              <QuestionLayout
                key={question.id}
                footer={footer}
                hasNext={index < request.questions.length - 1}
                text={<MessageMarkdown threadRef={props.threadRef} text={question.question} />}
              >
                {!props.embedded &&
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
                    placeholder={
                      question.options.length === 0
                        ? m(msg("Type your answer"))
                        : m(msg("Or type a custom answer"))
                    }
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
              </QuestionLayout>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      <View ref={footer} layout={{ gap: 10 }}>
        {queuedResponse ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            {props.embedded ? null : (
              <View
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                style={{ background: theme.subtle, cornerRadius: 22 }}
              >
                <Icon name="chevron.down" size={16} color={theme.icon} />
                <MenuOverlay
                  items={[]}
                  onSelect={NOOP_SELECT}
                  accessibilityTitle={m(msg("Collapse user input"))}
                  onPress={() => setCollapsed(true)}
                />
              </View>
            )}
            <View
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingLeft: 14,
                paddingRight: 10,
                paddingTop: 10,
                paddingBottom: 10,
              }}
              style={{ background: theme.subtle, cornerRadius: 16 }}
            >
              <Text fontSize={14} fontWeight="medium" color={theme.secondary} layout={{ flex: 1 }}>
                {m(msg("Queued to send on reconnect"))}
              </Text>
              {queuedResponse.attempted !== true ? (
                <Button
                  label={m(msg("Cancel"))}
                  tone="text"
                  onPress={() => void cancelQueuedRequest(props.threadRef, request.requestId)}
                />
              ) : null}
            </View>
            {stop}
          </View>
        ) : (
          <>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              {props.embedded ? null : (
                <View
                  layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                  style={{ background: theme.subtle, cornerRadius: 22 }}
                >
                  <Icon name="chevron.down" size={16} color={theme.icon} />
                  <MenuOverlay
                    items={[]}
                    onSelect={NOOP_SELECT}
                    accessibilityTitle={m(msg("Collapse user input"))}
                    onPress={() => setCollapsed(true)}
                  />
                </View>
              )}
              <View layout={{ flex: 1 }}>
                <Button
                  label={
                    request.questions.length === 1
                      ? m(msg("Submit answer"))
                      : m(msg("Submit answers"))
                  }
                  fullWidth
                  tone={answers ? "primary" : "secondary"}
                  disabled={!canSubmit || disabled || answers === null}
                  onPress={() => void submitUserInput(props.threadRef, request)}
                />
              </View>
              {stop}
            </View>
            {request.dismissible && !props.embedded ? (
              <Button
                label={m(msg("Dismiss without answering"))}
                tone="text"
                fullWidth
                disabled={!canSubmit || responding}
                onPress={() => void dismissUserInput(props.threadRef, request)}
              />
            ) : null}
          </>
        )}
        {canSubmit ? null : (
          <Text fontSize={12} color={theme.tertiary}>
            {m(msg("This connection cannot submit answers."))}
          </Text>
        )}
      </View>
    </ScreenBoundCard>
  );
}

// The composer pill at its largest, its bottom gutter, and the gaps around the card.
const COMPOSER_RESERVE = 96;
// The same, plus the header above the card and some of the chat.
const EMBEDDED_RESERVE = 260;
const MIN_CARD_HEIGHT = 200;
// Card padding, border and the gaps around the question text and the footer.
const QUESTION_CARD_SPACING = 56;
const QUESTION_TEXT_MIN_HEIGHT = 80;
const NEXT_QUESTION_PEEK = 40;

const CardMaxHeightContext = createContext(0);

/** A long question scrolls in the room its answers leave, so they stay in view. */
function QuestionLayout(props: {
  readonly text: React.ReactNode;
  readonly footer: React.RefObject<ViewRef | null>;
  readonly hasNext: boolean;
  readonly children: React.ReactNode;
}) {
  const { footer } = props;
  const cardMaxHeight = useContext(CardMaxHeightContext);
  const answers = useRef<ViewRef>(null);
  const [reserved, setReserved] = useState(0);
  // Nitro views report no layout events, so read the native frames after each commit.
  const measure = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      if (answers.current === null || footer.current === null) return;
      setReserved(answers.current.getFrame().height + footer.current.getFrame().height);
    });
    return () => cancelAnimationFrame(frame);
  }, [footer]);
  useEffect(() => measure());
  return (
    <View layout={{ gap: 8, paddingTop: 4 }}>
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{
          flex: undefined,
          maxHeight: Math.max(
            QUESTION_TEXT_MIN_HEIGHT,
            cardMaxHeight -
              reserved -
              QUESTION_CARD_SPACING -
              (props.hasNext ? NEXT_QUESTION_PEEK : 0),
          ),
        }}
      >
        <ScrollViewContent>{props.text}</ScrollViewContent>
      </ScrollView>
      <View ref={answers} layout={{ gap: 8 }}>
        <MarkdownImageLayoutContext value={measure}>{props.children}</MarkdownImageLayoutContext>
      </View>
    </View>
  );
}

/**
 * A Card that stops below the navigation bar instead of growing under it. Reads the top inset
 * here so the nav bar's per-frame minimize animation re-renders only this wrapper.
 */
function ScreenBoundCard(props: { readonly reserve: number; readonly children: React.ReactNode }) {
  const theme = useTheme();
  const { height } = useScreenSize();
  const insets = useSafeArea("top");
  const bottomInset = useBottomInset();
  const maxHeight = Math.max(MIN_CARD_HEIGHT, height - insets.top - bottomInset - props.reserve);
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1, maxHeight }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      <CardMaxHeightContext value={maxHeight}>{props.children}</CardMaxHeightContext>
    </View>
  );
}
