import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { citationFromViewedThread } from "@t3tools/client-runtime/citation-source";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { fileQuotePreview } from "@t3tools/client-runtime/user-message";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReviewCommentContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createAssistantTextSelector,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { Platform } from "nitro-ui-core";
import type { StackNavigationProp } from "nitro-ui-navigation";
import {
  MaskedView,
  renderRoot,
  Text,
  TextInput,
  type TextInputRef,
  View,
  ViewController,
} from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { currentFormattingLocale, m as mNow, useMessages } from "../../i18n/messages.ts";
import { resolveHighlightLanguage } from "../../lib/highlightLanguage.ts";
import { tokenizeCode, type HighlightedToken } from "../../lib/highlights.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { alert, copyText } from "../../ui/uikit.ts";
import {
  assistantCitationDraftWithinLimit,
  extractQuotablePassages,
  selectedCitationPassage,
} from "./assistantCitationHelpers.ts";

export { assistantCitationDraftWithinLimit, extractQuotablePassages };

const CONTEXT_CHARS = 80;

function contextBefore(prefix: string) {
  const flat = prefix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimStart();
  const cut = flat.slice(-CONTEXT_CHARS);
  // A space only at the quote's edge marks no partial word to drop.
  const start = cut.indexOf(" ") + 1;
  return `…${cut.slice(start < cut.length ? start : 0)}`;
}

function contextAfter(suffix: string) {
  const flat = suffix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimEnd();
  const cut = flat.slice(0, CONTEXT_CHARS);
  const end = cut.lastIndexOf(" ");
  return `${cut.slice(0, end > 0 ? end : -1)}…`;
}

type CitationSheetTarget =
  | { readonly kind: "file"; readonly session: number; readonly record: ReviewCommentContextRecord }
  | {
      readonly kind: "view";
      readonly session: number;
      readonly citation: AssistantCitation;
      readonly onRemove?: () => void;
      readonly onCommentChange?: (comment: string) => void;
      readonly canChangeComment?: (comment: string) => boolean;
      readonly onOpenThread?: (citation: AssistantCitation) => void;
      readonly justCited?: boolean;
    }
  | {
      readonly kind: "pick";
      readonly session: number;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly markdown: string;
      readonly onCite: (citation: AssistantCitation) => void;
    };

const sheetTargetAtom = Atom.make<CitationSheetTarget | null>(null).pipe(Atom.keepAlive);
/** The open quote's comment as typed, which the native Done button saves. */
const commentAtom = Atom.make("").pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

function presentCitationSheet(
  target: CitationSheetTarget,
  title: string,
  handlers?: { readonly onConfirm: (() => void) | undefined; readonly onClosed: () => void },
) {
  appAtomRegistry.set(sheetTargetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <CitationSheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    title,
    "",
    true,
    () => {},
    () => {
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
      handlers?.onClosed();
    },
    handlers?.onConfirm,
  );
}

function dismissCitationSheet(session: number) {
  if (appAtomRegistry.get(sheetTargetAtom)?.session !== session) return;
  appAtomRegistry.set(sheetTargetAtom, null);
  uikit().dismissSheet();
}

/** Opens apps/mobile's AssistantCitationSheet for an existing citation chip or link. */
export function openAssistantCitationSheet(input: {
  readonly citation: AssistantCitation;
  readonly onRemove?: () => void;
  readonly onCommentChange?: (comment: string) => void;
  readonly canChangeComment?: (comment: string) => boolean;
  readonly onOpenThread?: (citation: AssistantCitation) => void;
  /** Opened by Cite: only the quote and its comment, focused. */
  readonly justCited?: boolean;
  /** Runs once the sheet has closed, however it closed. */
  readonly onClosed?: () => void;
}): void {
  presentQuote(input, input.citation.comment ?? "");
}

function presentQuote(
  input: Parameters<typeof openAssistantCitationSheet>[0],
  initialComment: string,
): void {
  const { onClosed, ...target } = input;
  const { citation, onCommentChange, canChangeComment } = input;
  const session = ++sessions;
  let unsaved: string | null = null;
  appAtomRegistry.set(commentAtom, initialComment);
  presentCitationSheet(
    { kind: "view", session, ...target },
    mNow(msg({ context: "noun, a quoted passage" })`Quote`),
    {
      onConfirm: onCommentChange
        ? () => {
            const comment = appAtomRegistry.get(commentAtom);
            if (comment.trim() === (citation.comment ?? "")) return;
            if (canChangeComment?.(comment) === false) unsaved = comment;
            else onCommentChange(comment);
          }
        : undefined,
      // Done always closes the native sheet, so a comment that did not fit comes back to shorten.
      onClosed: () => (unsaved === null ? onClosed?.() : presentQuote(input, unsaved)),
    },
  );
}

/** Shows the message or preview a quote came from, in this thread if it has it, or the one it was taken in. */
export function goToCitedMessage(
  navigation: Pick<StackNavigationProp<DetailRoutes>, "push">,
  current: ScopedThreadRef,
  quote: AssistantCitation,
): void {
  const citation = citationFromViewedThread(
    quote,
    current,
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(current))?.projection
      .visibleTurnItems ?? [],
  );
  const key = scopedThreadKey(citation);
  requestThreadMessageJump(key, citation.messageId, citation);
  if (key === scopedThreadKey(current)) return;
  navigation.push("Thread", {
    environmentId: citation.environmentId,
    threadId: citation.threadId,
    title: "",
    subtitle: "",
  });
}

/** Opens a picker sheet to quote a passage from an assistant message into the composer. */
export function openQuoteAssistantMessageSheet(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly markdown: string;
  readonly onCite: (citation: AssistantCitation) => void;
}): void {
  const session = ++sessions;
  presentCitationSheet({ kind: "pick", session, ...input }, mNow(msg("Quote message")));
}

function FileQuoteLine({
  text,
  tokens,
  color,
}: {
  readonly text: string;
  readonly tokens: readonly HighlightedToken[] | undefined;
  readonly color: string;
}) {
  const label = (
    <Text font={monoFont} fontSize={12} color={color} numberOfLines={1} ellipsizeMode="tail">
      {text}
    </Text>
  );
  if (!tokens?.length || tokens.length > 64) return label;
  // Nitro labels accept only strings. One label masks the token colors so native
  // truncation still places a single ellipsis at the end of the whole line.
  const colors = [];
  let offset = 0;
  for (const token of tokens) {
    offset += token.content.length;
    colors.push(
      <Text
        key={offset}
        font={monoFont}
        fontSize={12}
        numberOfLines={1}
        layout={{ flexShrink: 0 }}
        style={{ background: token.color ?? color }}
        color="#00000000"
      >
        {token.content}
      </Text>,
    );
  }
  return (
    <MaskedView
      maskElement={label}
      layout={{ flexDirection: "row", overflow: "hidden" }}
      // Android applies the mask only to a view that has a background.
      style={{ background: "#00000000" }}
    >
      {colors}
    </MaskedView>
  );
}

export function FileQuoteCard({ record }: { readonly record: ReviewCommentContextRecord }) {
  const theme = useTheme();
  const { lines, code } = fileQuotePreview(record);
  const language = resolveHighlightLanguage({ path: record.filePath });
  const tokens = useMemo(
    () => (code && language !== "text" ? tokenizeCode(code, language) : null),
    [code, language],
  );
  return (
    <Pressable
      onPress={() =>
        presentCitationSheet({ kind: "file", session: ++sessions, record }, record.label)
      }
      layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, gap: 2 }}
      style={{
        background: colorWithAlpha(theme.userBubbleForeground, 0x20 / 255),
        cornerRadius: 8,
      }}
    >
      <Text fontSize={12} fontWeight="medium" color={theme.userBubbleForeground} numberOfLines={1}>
        {record.label}
      </Text>
      <View layout={{ flexDirection: "row", gap: 12 }}>
        <View layout={{ gap: 2 }} style={{ opacity: 0.55 }}>
          {lines.map((line) => (
            <Text
              key={line.number}
              font={monoFont}
              fontSize={12}
              color={theme.userBubbleForeground}
              textAlign="end"
            >
              {String(line.number)}
            </Text>
          ))}
        </View>
        <View layout={{ gap: 2, flexShrink: 1 }}>
          {lines.map((line, index) => (
            <FileQuoteLine
              key={line.number}
              text={line.text}
              color={theme.userBubbleForeground}
              tokens={tokens?.highlightLine(index, theme.appearance)}
            />
          ))}
        </View>
      </View>
    </Pressable>
  );
}

function CitationSheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  const theme = useTheme();
  if (target === null) return null;
  if (target.kind === "file") {
    return (
      <ScrollPage
        gap={12}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        <Text fontSize={13} color={theme.muted}>
          {target.record.filePath}
        </Text>
        <Text font={monoFont} fontSize={13} lineHeight={19} color={theme.foreground}>
          {target.record.diff}
        </Text>
      </ScrollPage>
    );
  }
  if (target.kind === "view") {
    return (
      <AssistantCitationSheetContent
        key={target.session}
        citation={target.citation}
        onClose={() => dismissCitationSheet(target.session)}
        onRemove={
          target.onRemove
            ? () => {
                target.onRemove?.();
                dismissCitationSheet(target.session);
              }
            : undefined
        }
        onCommentChange={target.onCommentChange}
        canChangeComment={target.canChangeComment}
        onOpenThread={target.onOpenThread}
        justCited={target.justCited === true}
      />
    );
  }
  return (
    <QuoteAssistantMessageContent
      key={target.session}
      environmentId={target.environmentId}
      threadId={target.threadId}
      messageId={target.messageId}
      markdown={target.markdown}
      onCite={(citation) => {
        dismissCitationSheet(target.session);
        target.onCite(citation);
      }}
      onClose={() => dismissCitationSheet(target.session)}
    />
  );
}

function ActionRow(props: {
  readonly icon: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const color = props.destructive ? theme.danger : theme.foreground;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 50,
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <Icon name={props.icon} size={16} color={props.destructive ? theme.danger : theme.icon} />
      <Text fontSize={16} color={color} layout={{ flex: 1 }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

function AssistantCitationSheetContent(props: {
  readonly citation: AssistantCitation;
  readonly onClose: () => void;
  readonly onRemove?: (() => void) | undefined;
  readonly onCommentChange?: ((comment: string) => void) | undefined;
  readonly canChangeComment?: ((comment: string) => boolean) | undefined;
  readonly onOpenThread?: ((citation: AssistantCitation) => void) | undefined;
  readonly justCited: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { citation } = props;
  const comment = useAtomValue(commentAtom);
  const commentChanged = comment.trim() !== (citation.comment ?? "");
  const commentTooLong = commentChanged && props.canChangeComment?.(comment) === false;

  return (
    <ScrollPage
      // Just the quote and its comment fit above the keyboard, so the quote stays in view.
      lazy={!props.justCited}
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <View
        layout={{ flexDirection: "row", gap: 12, padding: 16 }}
        style={{ background: theme.groupedCard, cornerRadius: 16 }}
      >
        <View layout={{ width: 4 }} style={{ background: theme.primary, cornerRadius: 2 }} />
        <View layout={{ flex: 1, gap: 4 }}>
          {citation.prefix ? (
            <Text fontSize={14} lineHeight={20} color={theme.muted}>
              {contextBefore(citation.prefix)}
            </Text>
          ) : null}
          <Text
            fontSize={15}
            lineHeight={22}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={props.justCited ? 4 : undefined}
          >
            {citation.text}
          </Text>
          {citation.suffix ? (
            <Text fontSize={14} lineHeight={20} color={theme.muted}>
              {contextAfter(citation.suffix)}
            </Text>
          ) : null}
        </View>
      </View>

      {props.onCommentChange ? (
        <GroupedSection title={m(msg({ context: "noun" })`Comment`)}>
          <View layout={{ padding: 12, gap: 8 }}>
            {commentTooLong ? (
              <Text fontSize={13} color={theme.danger}>
                {m(
                  msg(
                    "This comment makes the message too long to send. Shorten it to save and close.",
                  ),
                )}
              </Text>
            ) : null}
            <TextInput
              ref={props.justCited ? focusOnMount : undefined}
              multiline
              defaultValue={comment}
              placeholder={m(msg("Add an optional comment…"))}
              onTextChanged={(change) =>
                appAtomRegistry.set(
                  commentAtom,
                  change.text.slice(0, ASSISTANT_CITATION_MAX_COMMENT_LENGTH),
                )
              }
              // iOS doesn't scroll the sheet to the cursor, so there a long comment scrolls inside.
              layout={{
                minHeight: 84,
                maxHeight: Platform.OS === "ios" ? 160 : undefined,
                height: undefined,
              }}
            />
          </View>
        </GroupedSection>
      ) : citation.comment ? (
        <GroupedSection title={m(msg({ context: "noun" })`Comment`)}>
          <View layout={{ padding: 16 }}>
            <Text fontSize={15} lineHeight={22} color={theme.foreground}>
              {citation.comment}
            </Text>
          </View>
        </GroupedSection>
      ) : null}

      {props.justCited ? null : (
        <GroupedSection>
          {[
            ...(props.onOpenThread
              ? [
                  <ActionRow
                    key="go"
                    icon="arrow.up.right"
                    label={m(msg("Go to message"))}
                    onPress={() => {
                      if (commentTooLong) return;
                      if (commentChanged) props.onCommentChange?.(comment);
                      props.onClose();
                      props.onOpenThread?.(citation);
                    }}
                  />,
                ]
              : []),
            <ActionRow
              key="copy"
              icon="doc.on.doc"
              label={m(msg("Copy quote"))}
              onPress={() => copyText(citation.text)}
            />,
            ...(props.onRemove
              ? [
                  <ActionRow
                    key="remove"
                    icon="trash"
                    label={m(msg("Remove from draft"))}
                    destructive
                    onPress={props.onRemove}
                  />,
                ]
              : []),
          ]}
        </GroupedSection>
      )}
    </ScrollPage>
  );
}

type CitationSource = Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">;

function passageCitation(
  source: CitationSource,
  normalized: string,
  chosen: ReturnType<typeof selectedCitationPassage>,
): AssistantCitation | null {
  if (chosen.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
    alert(
      mNow(msg("Quote is too long")),
      mNow(
        msg`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(currentFormattingLocale()) }} characters to cite.`,
      ),
    );
    return null;
  }
  const selector = createAssistantTextSelector(normalized, chosen.start, chosen.end);
  if (selector === null) {
    alert(
      mNow(msg("Unable to locate quote")),
      mNow(msg("Select more surrounding text to cite its source accurately.")),
    );
    return null;
  }
  return {
    version: 1,
    environmentId: source.environmentId,
    threadId: source.threadId,
    messageId: source.messageId,
    ...selector,
  };
}

export function citeSelection(
  source: CitationSource,
  onQuote: (citation: AssistantCitation) => void,
) {
  return (text: string, start: number, end: number) => {
    const citation = passageCitation(source, text, selectedCitationPassage(text, start, end));
    if (citation) onQuote(citation);
  };
}

function QuoteAssistantMessageContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly markdown: string;
  readonly onCite: (citation: AssistantCitation) => void;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const normalized = props.markdown.replace(/\r\n/g, "\n");
  const passages = extractQuotablePassages(normalized);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [comment, setComment] = useState("");
  const chosen = passages[selectedIndex] ?? passages[0] ?? null;

  const confirmQuote = () => {
    if (chosen === null) return;
    const base = passageCitation(props, normalized, chosen);
    if (!base) return;
    const trimmedComment = comment.trim();
    props.onCite(trimmedComment ? withAssistantCitationComment(base, trimmedComment) : base);
  };

  return (
    <ScrollPage
      lazy
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} color={theme.secondary}>
        {m(msg("Choose a passage to quote in your reply."))}
      </Text>
      {passages.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("No quotable text in this message."))}
        </Text>
      ) : (
        <GroupedSection>
          {passages.map((passage, index) => {
            const selected = index === selectedIndex;
            return (
              <Pressable
                key={`${passage.start}:${passage.end}`}
                onPress={() => setSelectedIndex(index)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <Text
                  fontSize={14}
                  lineHeight={20}
                  color={selected ? theme.foreground : theme.secondary}
                  numberOfLines={4}
                  layout={{ flex: 1 }}
                >
                  {passage.text}
                </Text>
                {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
              </Pressable>
            );
          })}
        </GroupedSection>
      )}
      <GroupedSection title={m(msg({ context: "noun" })`Comment`)}>
        <View layout={{ padding: 12 }}>
          <TextInput
            multiline
            defaultValue=""
            placeholder={m(msg("Add an optional comment…"))}
            onTextChanged={(change) =>
              setComment(change.text.slice(0, ASSISTANT_CITATION_MAX_COMMENT_LENGTH))
            }
            layout={{ minHeight: 68, height: undefined }}
          />
        </View>
      </GroupedSection>
      <Button
        label={m(msg("Quote in reply"))}
        tone="primary"
        fullWidth
        disabled={chosen === null}
        onPress={confirmQuote}
      />
    </ScrollPage>
  );
}
