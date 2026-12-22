import { searchProviderSkills } from "~/providerSkillSearch";
import { scoreCommandSearch } from "./composerSlashCommandSearch";
import { quoteShift, trackQuoteShift } from "~/lib/quoteShift";
import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
} from "@dnd-kit/core";
import {
  snapCenterToCursor,
  restrictToHorizontalAxis,
  restrictToFirstScrollableAncestor,
} from "@dnd-kit/modifiers";
import { createPortal, flushSync } from "react-dom";
import { QuoteDockContext } from "./QuoteDock";
import { ProjectIconGlyph } from "../ProjectFavicon";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  BookmarkIcon,
  CheckIcon,
  PenLineIcon,
  Trash2Icon,
  GripVerticalIcon,
  SmilePlusIcon,
  SendIcon,
  PanelRightOpenIcon,
  PanelRightDashedIcon,
  ZapIcon,
  ListIcon,
  RotateCwIcon,
  QuoteIcon,
  HistoryIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  lazy,
  memo,
  Suspense,
  useId,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  availableReplies,
  permitsReply,
  BOOKMARKLET_PREFIX,
  type ReplyCatalog,
  type SelectionQuoteAction,
  completeSelectionQuery,
  selectionBookmarks,
  matchSelectionQuotes,
  normalizeSelectionBookmark,
  bookmarkLabelText,
  SELECTION_BOOKMARK_MAX_LENGTH,
  SELECTION_QUOTE_VISIBLE_MATCHES,
  selectionQuoteLabel,
  selectionQuoteKey,
  useSelectionQuoteStore,
  withSyncedBookmarks,
  type CiteDispatch,
  type SelectionQuoteEntry,
  type SelectionQuoteMatch,
} from "~/lib/selectionQuotes";
import type { AssistantCitationSpeechTarget } from "./AssistantCitationCommentEditor";
import { assistantCitationCommentChanged } from "./assistantCitationCommentDismissal";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useQuoteBookmarkSync } from "~/hooks/useQuoteBookmarkSync";
import { cn } from "~/lib/utils";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { PreviewCard, PreviewCardTrigger, PreviewCardPopup } from "../ui/preview-card";
import { toastManager } from "../ui/toast";
import { isCommandPaletteOpen, openCommandPalette } from "~/commandPaletteBus";
import {
  runQuoteBookmarklet,
  QuoteShellContext,
  reviewedBookmarklets,
  reviewBookmarklet,
} from "~/lib/quoteBookmarklet";

const BookmarkSymbolPicker = lazy(() => import("./BookmarkSymbolPicker"));
export function ComposerSymbolButton({ onPick }: { onPick: (value: string) => void }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const label = open ? gt`Close` : gt`Pick symbol`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-muted"
            aria-label={label}
            title={label}
          />
        }
      >
        {open ? <XIcon /> : <SmilePlusIcon />}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="lg" padding="compact" finalFocus={false}>
        <Suspense fallback={null}>
          <BookmarkSymbolPicker
            textOnly
            onPick={(value) => {
              setOpen(false);
              onPick(value);
            }}
          />
        </Suspense>
      </PopoverPopup>
    </Popover>
  );
}

const dragModifiers = [
  snapCenterToCursor,
  restrictToHorizontalAxis,
  restrictToFirstScrollableAncestor,
];

function BookmarkGlyph({ symbol }: { symbol: string }) {
  const label = bookmarkLabelText(symbol);
  if (!label.includes(":lucide-")) return label;
  const content: ReactNode[] = [];
  let start = 0;
  for (const match of label.matchAll(/:lucide-([a-z0-9-]+):/g)) {
    content.push(
      label.slice(start, match.index),
      <ProjectIconGlyph
        key={match.index}
        icon={{ kind: "lucide", name: match[1]!, color: "gray" }}
        className="inline-block size-3.5 align-middle"
      />,
    );
    start = match.index + match[0].length;
  }
  return (
    <>
      {content}
      {label.slice(start)}
    </>
  );
}

function scrollBookmarks(element: HTMLDivElement | null) {
  if (!element) return;
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const before = element.scrollLeft;
    element.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    if (before !== element.scrollLeft) event.preventDefault();
  };
  element.addEventListener("wheel", onWheel, { passive: false });
  return () => element.removeEventListener("wheel", onWheel);
}

const initialRows = SELECTION_QUOTE_VISIBLE_MATCHES + 2;
const bookmarkSensors = [
  { sensor: PointerSensor, options: { activationConstraint: { distance: 6 } } },
];
interface ReplyEditor {
  environmentId: EnvironmentId | null;
  original?: SelectionQuoteEntry;
  previousQuery: string;
  bookmark: string | null;
  focusSymbol: boolean;
}

interface QuoteReplyMenuProps {
  environmentId: EnvironmentId;
  source?: AssistantCitation;
  placement?: "dock" | "above" | "below";
  group?: {
    viewport: HTMLElement | null;
    citations: readonly AssistantCitation[];
    remove: (index: number) => void;
  };
  commentEdit?: {
    speechTarget?: AssistantCitationSpeechTarget | undefined;
    onDraftChange?: ((text: string) => void) | undefined;
    onCancel?: (() => void) | undefined;
    onRemove?: (() => void) | undefined;
  };
  draft?: string;
  catalog: ReplyCatalog;
  hasCitation: boolean;
  dispatch?: CiteDispatch | undefined;
  sideChatDisabledReason?: string | null | undefined;
  onApply: (text: string, action: SelectionQuoteAction, replaceDraft: boolean) => Promise<boolean>;
  onDismiss: (restoreFocus: boolean) => void;
}

export function QuoteReplyMenu({
  draft = "",
  onApply,
  onDismiss,
  catalog,
  dispatch,
  ...rest
}: QuoteReplyMenuProps) {
  // Read these together when a reply starts. The matching callback checks that an async filter
  // has not outlived its draft, without re-rendering every bookmark as the user types.
  const snapshot = useStableCallback(() => ({ draft, onApply }));
  const dismiss = useStableCallback(onDismiss);
  return (
    <ReplyMenuContent
      {...rest}
      commands={catalog.commands}
      skills={catalog.skills}
      {...dispatch}
      snapshot={snapshot}
      onDismiss={dismiss}
    />
  );
}

type ReplyMenuContentProps = Omit<
  QuoteReplyMenuProps,
  "draft" | "onApply" | "catalog" | "dispatch"
> &
  ReplyCatalog &
  Partial<CiteDispatch> & {
    snapshot: () => { draft: string; onApply: QuoteReplyMenuProps["onApply"] };
  };

const ReplyMenuContent = memo(function ReplyMenuContent({
  environmentId,
  source,
  group,
  placement = "dock",
  commentEdit,
  hasCitation,
  sideChatDisabledReason,
  commands,
  skills,
  snapshot,
  onDismiss,
  ...dispatch
}: ReplyMenuContentProps) {
  const catalog = { commands, skills };
  const [expanded, setExpanded] = useState(false);
  const open = !!source || expanded;
  const view = useOwnerWindow();
  const gt = useGT();
  const hiddenThread = use(HiddenThreadContext);
  const [query, setQuery] = useState(source?.comment ?? "");
  const [picking, setPicking] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const [shownRows, setShownRows] = useState(initialRows);
  const [previewOpen, setPreviewOpen] = useState(false);
  // null until the user picks a row with the arrow keys or a click.
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [moving, setMoving] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const runShell = use(QuoteShellContext);
  const reviewKey = (text: string) =>
    text.startsWith("|")
      ? JSON.stringify([environmentId, text.startsWith("||") ? "stdin" : "append", text])
      : text;
  const listId = useId();
  const [editor, setEditor] = useState<ReplyEditor | null>(null);
  const [suggestionIndex, setSuggestionIndex] = useState<number | null>(null);
  const [editingPrefix, setEditingPrefix] = useState(false);
  const symbolRef = useRef<HTMLTextAreaElement>(null);
  // Held keys decide what Enter does, so the Cite button says it.
  const [heldModifiers, setHeldModifiers] = useState({
    altKey: false,
    shiftKey: false,
    alternate: false,
  });
  const toolbarRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const { entries: localEntries, saveReply, moveBookmark } = useSelectionQuoteStore();
  const sync = useQuoteBookmarkSync();
  const target = hasCitation && !heldModifiers.altKey ? "later" : source ? "first" : "composer";
  const records = sync.environmentId
    ? withSyncedBookmarks(localEntries, sync.bookmarks ?? [])
    : localEntries;
  const browsing = !editor && !picking;
  const entries = browsing ? availableReplies(records, query, catalog, target) : [];
  const search = commentEdit && query === source?.comment ? "" : query;
  const matches =
    open && browsing
      ? matchSelectionQuotes(
          search.trim() ? entries : entries.filter((entry) => !entry.bookmark),
          search,
        )
      : [];
  const bookmarks = !browsing
    ? []
    : search.trim()
      ? matches.filter((match) => match.entry.bookmark).map((match) => match.entry)
      : selectionBookmarks(entries);
  const recents = matches.filter((match) => !match.entry.bookmark);
  const choices = recents
    .map((match) => match.entry)
    .filter((entry) => entry.favorite || entry.lastUsedAt > 0);
  const activeEntry = highlighted
    ? (bookmarks.find((entry) => selectionQuoteKey(entry) === highlighted) ??
      choices.find((entry) => selectionQuoteKey(entry) === highlighted))
    : undefined;
  const suggestionPrefix =
    editor?.bookmark != null && editingPrefix ? query.match(/^([/$])([^\s/]*)($|\s)/u) : null;
  const trigger = suggestionPrefix?.[1];
  const suggestions = trigger
    ? bookmarkSuggestions(
        catalog,
        trigger,
        suggestionPrefix?.[2] ?? "",
        !!source,
        !sideChatDisabledReason,
      )
    : [];
  const suggestion = suggestionIndex !== null ? suggestions[suggestionIndex] : undefined;
  const editing = editor !== null;
  const focusSymbol = editor?.focusSymbol;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- select the saved text only after React has populated the input
  useLayoutEffect(() => {
    if (!editing) return;
    const field = focusSymbol ? symbolRef.current : fieldRef.current;
    field?.focus({ preventScroll: true });
    if (focusSymbol && field) field.setSelectionRange(field.value.length, field.value.length);
    else field?.select();
  }, [editing, focusSymbol]);
  const updateQuery = (text: string) => {
    setQuery(text);
    setSuggestionIndex(null);
    if (!editor) commentEdit?.onDraftChange?.(text);
    setShownRows(initialRows);
    setHighlighted(null);
  };
  const insertSuggestion = (value: string) => {
    const field = fieldRef.current;
    if (!field) return;
    const tail = query.slice(query.search(/\s/u) < 0 ? query.length : query.search(/\s/u));
    const text = value + (tail || " ");
    if (text.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return;
    flushSync(() => {
      updateQuery(text);
      setEditingPrefix(false);
    });
    field.focus({ preventScroll: true });
    field.setSelectionRange(value.length + 1, value.length + 1);
  };
  const speech = useTextFieldSpeech({
    environmentId,
    ownerKey:
      commentEdit?.speechTarget?.ownerKey ??
      (source
        ? JSON.stringify([
            source.threadId,
            source.messageId,
            source.start,
            source.end,
            source.attachmentId,
          ])
        : "composer-replies"),
    label: commentEdit?.speechTarget?.label,
    persistentDraft: commentEdit?.speechTarget?.persistentDraft,
    text: query,
    textareaRef: fieldRef,
    onTextChange: updateQuery,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapsed bookmarks also accept modified clicks
  useEffect(() => trackQuoteShift(view), [view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks held modifier keys so the Cite button says what Enter will do
  useEffect(() => {
    if (!open) return;
    const update = (event: KeyboardEvent) => {
      const { altKey } = event;
      const shiftKey = quoteShift(view, event);
      const alternate = event.ctrlKey || event.metaKey;
      setHeldModifiers((prev) =>
        prev.altKey === altKey && prev.shiftKey === shiftKey && prev.alternate === alternate
          ? prev
          : { altKey, shiftKey, alternate },
      );
    };
    const reset = () => setHeldModifiers({ altKey: false, shiftKey: false, alternate: false });
    view.document.addEventListener("keydown", update, true);
    view.document.addEventListener("keyup", update, true);
    view.addEventListener("blur", reset);
    return () => {
      view.document.removeEventListener("keydown", update, true);
      view.document.removeEventListener("keyup", update, true);
      view.removeEventListener("blur", reset);
    };
  }, [open, view]);

  const quotePreviews = useRef<HTMLDivElement>(null);
  const quoteCount = group?.citations.length ?? 0;
  const previousQuoteCount = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal newly added passages without moving the row when a passage is removed
  useLayoutEffect(() => {
    const row = quotePreviews.current;
    if (row && quoteCount > previousQuoteCount.current) row.scrollLeft = row.scrollWidth;
    previousQuoteCount.current = quoteCount;
  }, [quoteCount]);
  const previousQuery = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- show the top matches for a new query and keep keyboard choices in view
  useLayoutEffect(() => {
    if (highlighted || suggestionIndex !== null) {
      toolbarRef.current
        ?.querySelector('[aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else if (previousQuery.current !== query) {
      toolbarRef.current?.querySelectorAll('[role="listbox"]').forEach((list) => {
        list.scrollTo({ top: 0, left: 0 });
      });
    }
    previousQuery.current = query;
  }, [highlighted, query, suggestionIndex]);

  const below = placement === "below";
  const tooLong = group
    ? group.citations.some((item) => item.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
    : (source?.text.length ?? 0) > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const sourceText = () =>
    group ? group.citations.map((item) => item.text).join("\n\n") : source?.text;
  const typed = query.trim();
  const shellHint = typed.startsWith("||")
    ? gt`Runs in this project with the quote or draft on stdin and in $1. Output becomes the reply.`
    : gt`Appends the quote or draft as one argument. Use || to read from stdin. Output becomes the reply.`;
  const symbols = typed ? bookmarks.filter((entry) => entry.bookmark === typed) : [];
  const pickedEntry =
    activeEntry ??
    (commentEdit
      ? undefined
      : (entries.find((entry) => entry.text === typed) ??
        (symbols.length === 1 ? symbols[0] : undefined)));
  const reply = pickedEntry?.text ?? typed;
  const unavailable = heldModifiers.altKey && !editor ? sideChatDisabledReason : null;
  const citeDisabled = submitting || confirmDiscard || tooLong || Boolean(unavailable);
  const sendMode = resolveComposerDispatchMode({
    running: false,
    ...dispatch,
    alternateModifier: heldModifiers.alternate,
  });
  const DispatchBadge =
    sendMode === "steer"
      ? ZapIcon
      : sendMode === "queue"
        ? ListIcon
        : sendMode === "restart"
          ? RotateCwIcon
          : null;
  const sideLabel = heldModifiers.shiftKey ? gt`Side draft` : gt`Send side chat`;
  const citeLabel =
    commentEdit && heldModifiers.shiftKey
      ? gt`Save`
      : heldModifiers.shiftKey
        ? gt`Draft`
        : sendMode === "queue"
          ? gt`Queue`
          : sendMode === "steer"
            ? gt`Steer`
            : sendMode === "restart"
              ? gt`Restart`
              : gt`Send`;
  const shortcutHint = gt`Enter sends the whole draft. Left Shift saves to the draft. Right Shift+Enter starts a new line. Alt targets a side chat.`;

  const startEdit = (entry: SelectionQuoteEntry | undefined, focusSymbol: boolean) => {
    setExpanded(true);
    setPicking(false);
    setSuggestionIndex(null);
    setEditingPrefix(false);
    setEditor({
      environmentId: sync.environmentId,
      ...(entry ? { original: entry } : {}),
      previousQuery: query,
      focusSymbol: focusSymbol && Boolean(entry || typed),
      bookmark: entry?.bookmark ? bookmarkLabelText(entry.bookmark) : focusSymbol ? "" : null,
    });
    setQuery(entry?.text ?? typed);
    setHighlighted(null);
  };
  const exitEdit = (value: string) => {
    fieldRef.current?.focus({ preventScroll: true });
    updateQuery(value);
    commentEdit?.onDraftChange?.(value);
    setEditor(null);
  };
  const saveEdit = async (symbol = editor?.bookmark) => {
    if (!editor || submitting || editor.environmentId !== sync.environmentId) return;
    const previous = editor.original;
    const removing = symbol === null && previous?.bookmark !== undefined;
    const text = removing ? previous.text : typed;
    const bookmark = symbol && normalizeSelectionBookmark(symbol);
    if (!text || (symbol !== null && !bookmark)) return;
    if (sync.environmentId && (bookmark || removing)) {
      if (!sync.canEdit) return;
      const field = symbolRef.current;
      setSubmitting(true);
      const saved = await sync.write(sync.environmentId, [
        {
          ...(previous?.bookmark
            ? {
                previous: {
                  ...(previous.id && { id: previous.id }),
                  text: previous.text,
                  symbol: previous.bookmark,
                },
              }
            : {}),
          next: bookmark ? { text, symbol: bookmark } : null,
        },
      ]);
      setSubmitting(false);
      if (!saved || field !== symbolRef.current) return;
    } else {
      saveReply(text, {
        ...(previous ? { previous } : {}),
        ...(bookmark || removing ? { bookmark: bookmark || null } : {}),
      });
    }
    if (bookmark && (text.startsWith(BOOKMARKLET_PREFIX) || text.startsWith("|")))
      reviewBookmarklet(reviewKey(text));
    exitEdit(removing ? editor.previousQuery : text);
  };
  const removeBookmark = async (entry: SelectionQuoteEntry) => {
    if (!entry.bookmark || !sync.canEdit || submitting || moving) return;
    if (sync.environmentId) {
      setSubmitting(true);
      await sync.write(sync.environmentId, [
        {
          previous: { ...(entry.id && { id: entry.id }), text: entry.text, symbol: entry.bookmark },
          next: null,
        },
      ]);
      setSubmitting(false);
    } else saveReply(entry.text, { bookmark: null });
    if (highlighted === selectionQuoteKey(entry)) setHighlighted(null);
  };
  const bookmarkUnavailable = !sync.canEdit
    ? gt`Reconnect with settings access to edit synced bookmarks.`
    : undefined;
  const editorDisabled =
    submitting ||
    (editor && editor.environmentId !== sync.environmentId) ||
    (editor?.bookmark != null && !sync.canEdit);
  const toggleFavorite = () => {
    saveReply(reply, { favorite: !pickedEntry?.favorite });
  };

  const dismiss = (restoreFocus = true) => {
    setExpanded(false);
    setQuery("");
    setShownRows(initialRows);
    setHighlighted(null);
    setPicking(false);
    setEditor(null);
    onDismiss(restoreFocus);
  };
  const discard = () => {
    if (commentEdit?.onCancel) commentEdit.onCancel();
    else dismiss();
  };
  const cancel = () => {
    if (speech.state.phase !== "idle") {
      speech.cancel();
      return;
    }
    if (commentEdit && assistantCitationCommentChanged(query, source?.comment)) {
      flushSync(() => setConfirmDiscard(true));
      keepEditingRef.current?.focus();
      return;
    }
    discard();
  };
  const keepEditing = () => {
    setConfirmDiscard(false);
    fieldRef.current?.focus({ preventScroll: true });
  };
  const cite = async (
    modifiers: Pick<KeyboardEvent, "altKey" | "shiftKey" | "ctrlKey" | "metaKey">,
    picked = pickedEntry,
    sideChat = modifiers.altKey,
    send = !quoteShift(view, modifiers),
    dictated?: string,
  ) => {
    if (submitting || editing || confirmDiscard || tooLong || (sideChat && sideChatDisabledReason))
      return;
    if (speech.blocksSubmission && dictated === undefined) {
      speech.submitAfterDictation((text) => {
        if (toolbarRef.current) void cite(modifiers, undefined, sideChat, send, text);
      });
      return;
    }
    let text = dictated?.trim() ?? picked?.text ?? typed;
    if (text.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return;
    if (!source && !text) return;
    const action = {
      sideChat,
      send,
      alternate: modifiers.ctrlKey || modifiers.metaKey,
    };
    const literalEdit = commentEdit && !picked;
    if (!literalEdit && text.startsWith("//")) {
      openCommandPalette({ query: ">" + text.slice(2).trimStart() });
      return;
    }
    const bookmarklet = !literalEdit && text.startsWith(BOOKMARKLET_PREFIX);
    const pipe = !literalEdit && text.startsWith("|");
    if (pipe && !runShell) {
      toastManager.add({
        type: "warning",
        title: gt`Shell commands need terminal access to the project.`,
      });
      return;
    }
    if (
      (bookmarklet && !picked?.bookmark) ||
      (picked?.bookmark &&
        (pipe || (bookmarklet && sync.environmentId)) &&
        !reviewedBookmarklets().includes(reviewKey(text)))
    ) {
      startEdit(picked, true);
      return;
    }
    const root = toolbarRef.current;
    const { draft, onApply } = snapshot();
    setSubmitting(true);
    try {
      if (pipe && runShell) {
        const stdin = text.startsWith("||");
        const command = text.slice(stdin ? 2 : 1).trim();
        if (!command) return;
        const output = await runShell({
          command,
          text: sourceText() ?? draft,
          mode: stdin ? "stdin" : "append",
        });
        if (!output || !root || root !== toolbarRef.current) return;
        text = output;
      } else if (bookmarklet) {
        const output = await runQuoteBookmarklet(
          text.slice(BOOKMARKLET_PREFIX.length),
          sourceText() ?? draft,
        ).catch(() => null);
        if (!root || root !== toolbarRef.current) return;
        if (!output) {
          toastManager.add({
            type: "warning",
            title: gt`Bookmarklet failed. Return a non-empty string.`,
          });
          return;
        }
        text = output;
      }
      if (
        !literalEdit &&
        !permitsReply(text, catalog, action.sideChat ? (source ? "first" : "composer") : target)
      ) {
        toastManager.add({
          type: "warning",
          title: gt`This command or skill is unavailable here.`,
        });
        return;
      }
      if (!(await onApply(text, action, bookmarklet || pipe))) return;
      if (
        text &&
        !bookmarklet &&
        !pipe &&
        !text.startsWith("|") &&
        !text.startsWith(BOOKMARKLET_PREFIX)
      )
        saveReply(text, { used: true });
      if (commentEdit || (root && root === toolbarRef.current)) dismiss();
    } finally {
      setSubmitting(false);
    }
  };

  const pickSymbol = (value: string) => {
    const field = fieldRef.current;
    if (!field) return;
    const start = field.selectionStart;
    const end = field.selectionEnd;
    const next = query.slice(0, start) + value + query.slice(end);
    if (next.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return;
    flushSync(() => {
      updateQuery(next);
      setPicking(false);
    });
    field.focus({ preventScroll: true });
    field.setSelectionRange(start + value.length, start + value.length);
  };
  const symbolLabel = picking ? gt`Quick replies` : gt`Pick symbol`;
  const symbolButton = (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={symbolLabel}
      title={symbolLabel}
      aria-expanded={picking}
      disabled={submitting || speech.freezesEditor}
      onClick={() => {
        if (picking) fieldRef.current?.focus({ preventScroll: true });
        setPicking(!picking);
      }}
    >
      {picking ? <HistoryIcon /> : <SmilePlusIcon />}
    </Button>
  );

  const closeOutside = useEffectEvent(() => {
    if (submitting || dragging || speech.blocksSubmission || isCommandPaletteOpen(view)) return;
    if (
      commentEdit &&
      assistantCitationCommentChanged(editor?.previousQuery ?? query, source?.comment)
    ) {
      // Leaving a citation saves only its comment. Never run a filter or send on an outside click.
      void snapshot()
        .onApply(
          (editor?.previousQuery ?? query).trim(),
          {
            sideChat: false,
            send: false,
            alternate: false,
          },
          false,
        )
        .then((saved) => {
          if (saved) dismiss(false);
        });
    } else dismiss(false);
  });
  const visible = open || picking;
  const setOverlay = use(QuoteDockContext)?.setOverlay;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the timeline's scroll button above the currently open reply list
  useLayoutEffect(() => {
    if (placement !== "dock" || !setOverlay || !visible || hiddenThread) return;
    setOverlay(toolbarRef.current);
    return () => setOverlay(null);
  }, [setOverlay, visible, hiddenThread, placement]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the overlay on outside presses, including in the underlying composer
  useEffect(() => {
    if (!visible || hiddenThread) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!event.isPrimary || event.button !== 0 || !(target instanceof Element)) return;
      if (
        toolbarRef.current?.contains(target) ||
        (quoteShift(view, event) &&
          group &&
          (group.viewport?.contains(target) || target.closest("[data-cite-block]"))) ||
        target.closest(
          "[data-quote-bookmark-preview],[data-symbol-categories],[data-scroll-to-end]",
        )
      )
        return;
      if (
        target.scrollHeight > target.clientHeight &&
        event.clientX >= target.getBoundingClientRect().left + target.clientWidth
      )
        return;
      closeOutside();
    };
    view.document.addEventListener("pointerdown", outside, true);
    return () => view.document.removeEventListener("pointerdown", outside, true);
  }, [visible, hiddenThread, view, group]);

  const applyReply = useStableCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, entry: SelectionQuoteEntry) =>
      void cite(event, entry),
  );
  const editReply = useStableCallback(startEdit);
  const favoriteReply = useStableCallback((entry: SelectionQuoteEntry) =>
    saveReply(entry.text, { favorite: !entry.favorite }),
  );
  const canMove = !typed && sync.canEdit && !moving && !submitting && bookmarks.length > 1;
  const reorder = async (move: string, over: string) => {
    if (!canMove || move === over) return;
    const from = bookmarks.find((entry) => selectionQuoteKey(entry) === move);
    const to = bookmarks.find((entry) => selectionQuoteKey(entry) === over);
    if (!from || !to) return;
    if (!sync.environmentId) {
      moveBookmark(from.text, to.text);
      return;
    }
    setMoving(true);
    try {
      await sync.write(sync.environmentId, [
        {
          move: from.text,
          over: to.text,
          ...(from.id && { moveId: from.id }),
          ...(to.id && { overId: to.id }),
        },
      ]);
    } finally {
      setMoving(false);
    }
  };
  const moveHighlight = (step: 1 | -1, list = choices) => {
    if (!list.length) return;
    const index = activeEntry ? list.indexOf(activeEntry) : -1;
    const next =
      index === -1
        ? step === 1
          ? 0
          : list.length - 1
        : (index + step + list.length) % list.length;
    const entry = list[next]!;
    if (!entry.bookmark) {
      const row = recents.findIndex((match) => match.entry === entry);
      if (row >= shownRows) setShownRows(Math.max(shownRows + initialRows, row + 1));
    }
    setHighlighted(selectionQuoteKey(entry));
  };

  const complete = () => {
    const completed = activeEntry?.text ?? completeSelectionQuery(query, matches);
    if (completed !== null && completed !== query) {
      updateQuery(completed);
    } else {
      moveHighlight(1);
    }
  };

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      data-adding-quote={
        group &&
        !query &&
        !editor &&
        !picking &&
        !dragging &&
        !previewOpen &&
        !submitting &&
        speech.state.phase === "idle" &&
        heldModifiers.shiftKey
          ? ""
          : undefined
      }
      aria-label={source ? gt`Selection actions` : gt`Quick replies`}
      className={cn(
        "flex min-h-0 gap-1 overscroll-contain",
        below ? "flex-col" : "flex-col-reverse",
        visible && !source && "absolute inset-x-1.5 bottom-[calc(100%-2.75rem)] z-30",
        visible &&
          "overflow-y-auto rounded-xl border border-border/80 bg-popover/80 p-2 text-popover-foreground shadow-lg backdrop-blur-xs",
        visible &&
          (picking || editor
            ? "max-h-[min(60dvh,28rem,var(--quote-height,100dvh))]"
            : "max-h-[min(50dvh,26rem,var(--quote-height,100dvh))]"),
      )}
      onCopy={(event) => {
        const field = event.target as Partial<HTMLInputElement>;
        if (
          !source ||
          source.attachmentId ||
          query ||
          editor ||
          field.selectionStart !== field.selectionEnd
        )
          return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", sourceText() ?? source.text);
      }}
      aria-busy={submitting}
      onPointerDown={(event) => {
        if ((event.target as Element).closest("button:not([aria-haspopup])"))
          event.preventDefault();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (trigger) setEditingPrefix(false);
        else if (confirmDiscard) keepEditing();
        else if (picking) {
          setPicking(false);
          if (open) fieldRef.current?.focus();
          else onDismiss(true);
        } else if (editor) exitEdit(editor.previousQuery);
        else cancel();
      }}
    >
      {confirmDiscard && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <p role="status" className="me-auto">
            <T>Discard your comment?</T>
          </p>
          <Button type="button" size="xs" variant="destructive-outline" onClick={discard}>
            <T>Discard</T>
          </Button>
          <Button type="button" size="xs" ref={keepEditingRef} onClick={keepEditing}>
            <T>Keep editing</T>
          </Button>
        </div>
      )}
      {open && (
        <div
          className={cn(
            "@container flex shrink-0 flex-wrap gap-0.5",
            editor ? "items-end" : "items-center",
          )}
        >
          <textarea
            ref={fieldRef}
            autoFocus
            rows={1}
            maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH}
            readOnly={submitting || speech.freezesEditor || confirmDiscard}
            aria-controls={
              [
                bookmarks.length ? listId + "-bookmarks" : "",
                recents.length ? listId : "",
                trigger ? listId + "-suggestions" : "",
              ]
                .join(" ")
                .trim() || undefined
            }
            aria-activedescendant={
              suggestion
                ? listId + "-suggestion-" + suggestionIndex
                : activeEntry
                  ? listId + "-" + entries.indexOf(activeEntry)
                  : undefined
            }
            value={query}
            aria-label={
              commentEdit
                ? gt`Comment on selected text`
                : source
                  ? gt`Quote text or search saved quotes`
                  : gt`Quick replies`
            }
            aria-description={editor ? undefined : shortcutHint}
            placeholder={gt`Reply or search…`}
            onFocus={(event) => {
              if (editor)
                setEditingPrefix(
                  !/\s/u.test(event.currentTarget.value.slice(0, event.currentTarget.selectionEnd)),
                );
            }}
            onBlur={() => {
              if (editor) setEditingPrefix(false);
            }}
            onChange={(event) => {
              if (editor)
                setEditingPrefix(
                  !/\s/u.test(event.currentTarget.value.slice(0, event.currentTarget.selectionEnd)),
                );
              if (!editor && event.currentTarget.value === "//") {
                updateQuery("");
                openCommandPalette({ query: ">" });
              } else updateQuery(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (
                trigger &&
                suggestions.length &&
                !event.shiftKey &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey
              ) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const step = event.key === (below ? "ArrowDown" : "ArrowUp") ? 1 : -1;
                  const index = suggestionIndex ?? (step === 1 ? -1 : 0);
                  setSuggestionIndex((index + step + suggestions.length) % suggestions.length);
                  return;
                }
                if (event.key === "Tab" || (event.key === "Enter" && suggestion)) {
                  event.preventDefault();
                  if (!event.repeat) insertSuggestion((suggestion ?? suggestions[0]!).value);
                  return;
                }
              }
              if (
                canMove &&
                activeEntry?.bookmark &&
                (event.ctrlKey || event.metaKey) &&
                (event.key === "ArrowLeft" || event.key === "ArrowRight")
              ) {
                event.preventDefault();
                const step = event.key === "ArrowLeft" ? -1 : 1;
                const target = bookmarks[bookmarks.indexOf(activeEntry) + step];
                if (target) void reorder(selectionQuoteKey(activeEntry), selectionQuoteKey(target));
              } else if (
                !query &&
                bookmarks.length &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey &&
                (event.key === "ArrowLeft" || event.key === "ArrowRight")
              ) {
                event.preventDefault();
                moveHighlight(event.key === "ArrowLeft" ? -1 : 1, bookmarks);
              } else if (
                event.key === "Tab" &&
                !event.shiftKey &&
                (activeEntry || matches.length > 0) &&
                !editor &&
                (!pickedEntry || pickedEntry.text !== query)
              ) {
                event.preventDefault();
                complete();
              } else if (
                !event.shiftKey &&
                (event.key === "ArrowDown" || event.key === "ArrowUp")
              ) {
                if (choices.length === 0) return;
                event.preventDefault();
                moveHighlight(event.key === (below ? "ArrowDown" : "ArrowUp") ? 1 : -1);
              } else if (event.key === "Enter") {
                if (event.shiftKey && (editor || !quoteShift(view, event))) return;
                event.preventDefault();
                if (event.repeat) return;
                if (editor) void saveEdit();
                else void cite(event);
              }
            }}
            className="field-sizing-content block max-h-40 min-h-8 min-w-24 flex-1 resize-none rounded-md bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-muted-foreground"
          />
          {editor ? (
            <div className="mb-1 flex items-center gap-1">
              {editor.original?.bookmark && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title={gt`Remove bookmark`}
                  aria-label={gt`Remove bookmark`}
                  disabled={editorDisabled}
                  onClick={() => void saveEdit(null)}
                >
                  <Trash2Icon />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs-pill"
                disabled={submitting}
                onClick={() => exitEdit(editor.previousQuery)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                size="xs-pill"
                disabled={
                  editorDisabled || !typed || (editor.bookmark !== null && !editor.bookmark.trim())
                }
                onClick={() => void saveEdit()}
              >
                <CheckIcon aria-hidden="true" />
                <T>Save</T>
              </Button>
            </div>
          ) : (
            <>
              {symbolButton}
              <TextFieldSpeechControls speech={speech} />
              <Button
                type="button"
                size="icon-xs"
                variant={heldModifiers.altKey ? "ghost" : "default"}
                disabled={citeDisabled || (!source && !reply)}
                data-assistant-cite-action={
                  !source || hiddenThread ? undefined : citeDisabled ? "disabled" : "enabled"
                }
                aria-label={tooLong ? gt`Selection is too long to cite` : citeLabel}
                aria-description={shortcutHint}
                title={
                  unavailable ??
                  (tooLong ? gt`Selection is too long to cite` : citeLabel + " · " + shortcutHint)
                }
                onClick={(event) => void cite(event)}
              >
                {commentEdit && heldModifiers.shiftKey ? (
                  <CheckIcon />
                ) : heldModifiers.shiftKey ? (
                  <QuoteIcon aria-hidden="true" />
                ) : (
                  <span className="relative" aria-hidden="true">
                    <SendIcon />
                    {DispatchBadge && (
                      <span className="absolute -right-1.5 -bottom-1.5 flex size-3.5 items-center justify-center rounded-full bg-popover text-foreground shadow-sm">
                        <DispatchBadge className="size-2.5!" strokeWidth={3} />
                      </span>
                    )}
                  </span>
                )}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant={heldModifiers.altKey ? "default" : "ghost"}
                aria-label={sideLabel}
                aria-description={sideChatDisabledReason ?? shortcutHint}
                title={sideChatDisabledReason ?? sideLabel + " · " + shortcutHint}
                disabled={
                  submitting || tooLong || Boolean(sideChatDisabledReason) || (!source && !reply)
                }
                onClick={(event) => void cite(event, pickedEntry, true)}
              >
                {heldModifiers.shiftKey ? (
                  <PanelRightDashedIcon aria-hidden="true" />
                ) : (
                  <PanelRightOpenIcon aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={
                  submitting || !pickedEntry || (Boolean(pickedEntry.bookmark) && !sync.canEdit)
                }
                aria-label={gt`Edit the highlighted saved text`}
                title={gt`Change: edit the highlighted saved text, then Enter saves`}
                onClick={() => startEdit(pickedEntry, false)}
              >
                <PenLineIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-pressed={pickedEntry?.favorite ?? false}
                aria-label={gt`Favorite this quote to keep it at the top`}
                title={gt`Favorite: keep this quote at the top of the list`}
                disabled={submitting || !reply || reply.startsWith("|")}
                onClick={toggleFavorite}
              >
                <StarIcon
                  aria-hidden="true"
                  className={pickedEntry?.favorite ? "fill-current" : undefined}
                />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-pressed={pickedEntry?.bookmark !== undefined}
                aria-label={gt`Bookmark this quote with a symbol`}
                title={
                  bookmarkUnavailable ??
                  gt`Bookmark: mark this quote with a symbol shown in the bar`
                }
                disabled={submitting || !sync.canEdit}
                onClick={() =>
                  startEdit(
                    sync.environmentId &&
                      !activeEntry &&
                      pickedEntry?.text === typed &&
                      pickedEntry.bookmark
                      ? undefined
                      : pickedEntry,
                    true,
                  )
                }
              >
                <BookmarkIcon
                  aria-hidden="true"
                  className={pickedEntry?.bookmark ? "fill-current" : undefined}
                />
              </Button>
              {commentEdit?.onRemove && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Remove citation`}
                  title={gt`Remove citation`}
                  disabled={submitting || speech.blocksSubmission}
                  onClick={commentEdit.onRemove}
                >
                  <Trash2Icon />
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Cancel`}
                title={gt`Cancel`}
                disabled={submitting}
                onClick={cancel}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      )}
      {trigger && (
        <div
          id={listId + "-suggestions"}
          role="listbox"
          aria-label={trigger === "$" ? gt`Skills` : gt`Commands`}
          className={cn(
            "flex max-h-28 shrink-0 overflow-y-auto overscroll-contain rounded-md border border-border/60",
            !below && "flex-col-reverse",
            below && "flex-col",
          )}
        >
          {!suggestions.length && (
            <span className="p-2 text-xs text-muted-foreground" role="status">
              {trigger === "$"
                ? gt`No skills found. Try / to browse provider commands.`
                : gt`No matching command.`}
            </span>
          )}
          {suggestions.map((item, index) => (
            <button
              type="button"
              key={item.value}
              id={listId + "-suggestion-" + index}
              role="option"
              aria-selected={item === suggestion}
              tabIndex={-1}
              className="flex h-7 shrink-0 items-center gap-2 rounded px-2 text-left text-xs hover:bg-accent aria-selected:bg-accent"
              onClick={() => insertSuggestion(item.value)}
              title={item.description}
            >
              <span className="max-w-3/5 truncate font-medium">{item.value}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {item.description}
              </span>
            </button>
          ))}
        </div>
      )}
      {group && group.citations.length > 1 ? (
        <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <QuoteIcon className="size-3 shrink-0" />
          <span aria-live="polite" className="tabular-nums">
            {group.citations.length}
          </span>
          <div
            ref={quotePreviews}
            className="flex min-w-0 gap-1 overflow-x-auto overscroll-x-contain [scrollbar-width:thin]"
          >
            {group.citations.map((item, index) => (
              <div
                key={JSON.stringify([item.messageId, item.start, item.end, item.attachmentId])}
                className="flex max-w-44 shrink-0 items-center gap-0.5 rounded bg-muted/80 ps-1.5"
              >
                <SharedTooltipTrigger
                  label={item.text}
                  render={<span className="truncate" dir="auto" />}
                >
                  {item.text}
                </SharedTooltipTrigger>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={submitting}
                  title={gt`Remove quote`}
                  aria-label={gt`Remove quote` + " " + (index + 1)}
                  onClick={() => group.remove(index)}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : (
        source && (
          <div
            dir="auto"
            className="flex min-w-0 shrink-0 items-center gap-1.5 rounded bg-muted/60 px-1.5 py-1 text-xs text-muted-foreground"
          >
            <QuoteIcon className="size-3 shrink-0" />
            <span className="truncate">{source.text}</span>
          </div>
        )
      )}
      {picking && (
        <Suspense fallback={null}>
          <BookmarkSymbolPicker textOnly onPick={pickSymbol} />
        </Suspense>
      )}
      {!editor && !commentEdit && typed.startsWith("|") && (
        <p className="px-1 text-xs text-muted-foreground">{shellHint}</p>
      )}
      {(!open && !picking) || bookmarks.length > 0 ? (
        <div className="flex min-h-0 shrink-0 items-start gap-1">
          {!open && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              title={gt`Quick replies`}
              aria-label={gt`Quick replies`}
              aria-expanded={false}
              onClick={() => setExpanded(true)}
            >
              <HistoryIcon />
            </Button>
          )}
          {bookmarks.length > 0 && (
            <div
              id={listId + "-bookmarks"}
              role="listbox"
              aria-label={gt`Bookmarks`}
              ref={scrollBookmarks}
              className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain p-0.5 [scrollbar-width:thin]"
            >
              <DndContext
                sensors={bookmarkSensors}
                collisionDetection={closestCenter}
                modifiers={dragModifiers}
                autoScroll={{ canScroll: (node) => node.id === listId + "-bookmarks" }}
                onDragStart={({ active }) => {
                  setPreviewOpen(false);
                  setDragging(
                    bookmarks.find((entry) => selectionQuoteKey(entry) === active.id)?.bookmark ??
                      null,
                  );
                }}
                onDragCancel={() => setDragging(null)}
                onDragEnd={({ active, over }) => {
                  setDragging(null);
                  if (over) void reorder(String(active.id), String(over.id));
                }}
              >
                <PreviewCard<BookmarkPreview>
                  open={previewOpen && !dragging}
                  onOpenChange={(open) => setPreviewOpen(open && !dragging)}
                >
                  {({ payload }) => (
                    <>
                      {bookmarks.map((entry, index) => (
                        <BookmarkOption
                          key={selectionQuoteKey(entry)}
                          id={listId + "-" + entries.indexOf(entry)}
                          entry={entry}
                          index={index}
                          selected={entry === activeEntry}
                          canMove={canMove}
                          citeDisabled={citeDisabled}
                          onCite={applyReply}
                        />
                      ))}
                      {payload && (
                        <BookmarkPopup
                          {...payload}
                          canMove={canMove}
                          editDisabled={submitting || !sync.canEdit}
                          editTitle={bookmarkUnavailable ?? gt`Change`}
                          onEdit={() => {
                            setPreviewOpen(false);
                            startEdit(payload.entry, false);
                          }}
                          onDelete={() => {
                            setPreviewOpen(false);
                            void removeBookmark(payload.entry);
                          }}
                        />
                      )}
                    </>
                  )}
                </PreviewCard>
                {createPortal(
                  <DragOverlay dropAnimation={null} className="pointer-events-none" zIndex={100}>
                    {dragging && (
                      <span className="flex size-full items-center justify-center rounded-full border bg-popover text-xs text-popover-foreground shadow-sm">
                        <BookmarkGlyph symbol={dragging} />
                      </span>
                    )}
                  </DragOverlay>,
                  view.document.body,
                )}
              </DndContext>
            </div>
          )}
        </div>
      ) : null}
      {recents.length > 0 ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={gt`Matching quotes`}
          onScroll={({ currentTarget: list }) => {
            if (
              shownRows < recents.length &&
              list.scrollHeight - Math.abs(list.scrollTop) - list.clientHeight < 48
            )
              setShownRows(shownRows + initialRows);
          }}
          className={cn(
            "flex min-h-0 overflow-y-auto overscroll-contain rounded-md border border-border/60",
            below ? "flex-col" : "flex-col-reverse",
          )}
          style={{ maxHeight: SELECTION_QUOTE_VISIBLE_MATCHES * 32 }}
        >
          {recents.slice(0, shownRows).map((match) => {
            const selected = activeEntry === match.entry;
            return (
              <li
                key={match.entry.text}
                id={listId + "-" + entries.indexOf(match.entry)}
                role="option"
                aria-selected={selected}
                className="flex h-8 shrink-0 items-center gap-0.5 rounded px-1 hover:bg-accent aria-selected:bg-accent aria-selected:text-accent-foreground"
              >
                <ReplyButton
                  entry={match.entry}
                  ranges={match.ranges}
                  citeDisabled={citeDisabled}
                  onCite={applyReply}
                />
                <ReplyRowActions
                  entry={match.entry}
                  onEdit={editReply}
                  onFavorite={favoriteReply}
                  submitting={submitting}
                  bookmarkUnavailable={bookmarkUnavailable}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {editor ? (
        <>
          {editor.bookmark !== null && !below && <BookmarkReference text={typed} />}
          {editor.bookmark !== null && (
            <Suspense fallback={null}>
              <BookmarkSymbolPicker
                selected={normalizeSelectionBookmark(editor.bookmark)}
                disabled={editorDisabled}
                onPick={(value) => {
                  const input = symbolRef.current;
                  if (!input) return;
                  const start = input.selectionStart ?? input.value.length;
                  const end = input.selectionEnd ?? start;
                  const insert = bookmarkLabelText(value);
                  const label = input.value.slice(0, start) + insert + input.value.slice(end);
                  if (label.length > SELECTION_BOOKMARK_MAX_LENGTH) {
                    toastManager.add({ type: "warning", title: gt`The bookmark label is full.` });
                    return;
                  }
                  flushSync(() => setEditor({ ...editor, bookmark: label }));
                  input.setSelectionRange(start + insert.length, start + insert.length);
                  if (!typed) fieldRef.current?.focus({ preventScroll: true });
                  else if (!input.ownerDocument.activeElement?.matches("input[type=search]"))
                    input.focus({ preventScroll: true });
                }}
              >
                <label className="flex min-w-0 flex-1 items-start gap-1 text-xs text-muted-foreground">
                  <span className="flex h-7 shrink-0 items-center gap-1">
                    <BookmarkIcon className="size-3.5" />
                    <T>Label</T>
                  </span>
                  <span className="relative flex min-w-0 flex-1 items-center">
                    <textarea
                      rows={1}
                      ref={symbolRef}
                      autoFocus={editor.focusSymbol}
                      readOnly={submitting}
                      value={editor.bookmark}
                      maxLength={SELECTION_BOOKMARK_MAX_LENGTH}
                      placeholder={gt`e.g. ★`}
                      onChange={(event) =>
                        setEditor({
                          ...editor,
                          bookmark: event.currentTarget.value.replace(/[\r\n]+/g, " "),
                        })
                      }
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        if (!event.repeat) void saveEdit();
                      }}
                      className={cn(
                        "peer field-sizing-content max-h-24 min-h-7 w-full min-w-0 resize-none rounded-md border border-border bg-transparent px-2 py-1 text-sm leading-4.5 text-foreground focus:border-ring focus:outline-none",
                        editor.bookmark.includes(":lucide-") && "not-focus:text-transparent",
                      )}
                    />
                    {editor.bookmark.includes(":lucide-") && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-2 break-all text-sm text-foreground peer-focus:hidden"
                      >
                        <BookmarkGlyph symbol={editor.bookmark} />
                      </span>
                    )}
                  </span>
                </label>
              </BookmarkSymbolPicker>
            </Suspense>
          )}
          {editor.bookmark !== null && below && <BookmarkReference text={typed} />}
          {editor.bookmark !== null && sync.label && (
            <p className="px-1 text-xs text-muted-foreground">
              {bookmarkUnavailable ?? gt`Shared with everyone on ${{ environment: sync.label }}`}
            </p>
          )}
        </>
      ) : null}
    </div>
  );
});

function bookmarkSuggestions(
  catalog: ReplyCatalog,
  trigger: string,
  query: string,
  citing: boolean,
  canOpenSide: boolean,
) {
  if (trigger === "$") {
    return searchProviderSkills(catalog.skills, query).map((skill) => ({
      value: "$" + skill.name,
      description: skill.shortDescription ?? skill.description ?? skill.displayName ?? "",
    }));
  }
  const commands = canOpenSide
    ? [
        ...catalog.commands,
        { name: "side", input: { hint: "" } },
        { name: "btw", input: { hint: "" } },
      ]
    : catalog.commands;
  const seen = new Set<string>();
  const term = query.toLowerCase();
  return commands
    .flatMap((command) => {
      if ((citing && !command.input) || seen.has(command.name)) return [];
      seen.add(command.name);
      const description = command.description ?? command.input?.hint ?? "";
      const score = term ? scoreCommandSearch(command.name, description, term) : 0;
      return score === null ? [] : [{ value: "/" + command.name, description, score }];
    })
    .sort((a, b) => a.score - b.score);
}

function BookmarkReference({ text }: { text: string }) {
  const gt = useGT();
  const references = [
    {
      prefix: "||",
      name: gt`Standard input`,
      description: gt`Runs in this project with the quote or draft on stdin and in $1. Output becomes the reply.`,
    },
    {
      prefix: "|",
      name: gt`Shell`,
      description: gt`Appends the quote or draft as one argument. Use || to read from stdin. Output becomes the reply.`,
    },
    {
      prefix: "//",
      name: gt`Palette`,
      description: gt`Open the T3 Code command palette. Add a search term after // to filter commands.`,
    },
    {
      prefix: "/",
      name: gt`Commands`,
      description: gt`Start with /name. Only the first quote can invoke a command. Commands without arguments are available in the composer only.`,
    },
    {
      prefix: "$",
      name: gt`Skills`,
      description: gt`Start with $name to invoke a skill at the beginning of the message. Only the first quote can invoke a skill.`,
    },
    {
      prefix: BOOKMARKLET_PREFIX,
      name: gt`Bookmarklet`,
      description: gt`Review before saving. The function receives the quote or draft and returns feedback.`,
    },
  ];
  const [detail, setDetail] = useState<string | null>(null);
  const selected = references.find(({ prefix }) =>
    detail === null ? text.startsWith(prefix) : detail === prefix,
  );
  const infoId = useId();
  return (
    <div className="shrink-0 border-t border-border/60 px-1 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2">
        {references.map(({ prefix, name }) => (
          <Button
            key={prefix}
            type="button"
            size="micro"
            variant="link"
            aria-expanded={selected?.prefix === prefix}
            aria-controls={infoId}
            onClick={() => setDetail(selected?.prefix === prefix ? "" : prefix)}
          >
            <code>{prefix === BOOKMARKLET_PREFIX ? "JS" : prefix}</code>
            {name}
          </Button>
        ))}
      </div>
      <div id={infoId} aria-live="polite">
        {selected && <p className="py-1">{selected.description}</p>}
      </div>
    </div>
  );
}

const ReplyButton = memo(
  function ReplyButton({
    entry,
    ranges,
    citeDisabled,
    onCite,
  }: {
    entry: SelectionQuoteEntry;
    ranges: SelectionQuoteMatch["ranges"];
    citeDisabled: boolean;
    onCite: (event: ReactMouseEvent<HTMLButtonElement>, entry: SelectionQuoteEntry) => void;
  }) {
    return (
      <SharedTooltipTrigger
        label={entry.text}
        render={
          <button
            type="button"
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-1 text-start text-sm"
            disabled={citeDisabled}
            onClick={(event) => onCite(event, entry)}
          />
        }
      >
        <HighlightedLabel label={selectionQuoteLabel(entry)} ranges={ranges} />
      </SharedTooltipTrigger>
    );
  },
  (a, b) =>
    a.entry === b.entry &&
    a.citeDisabled === b.citeDisabled &&
    a.onCite === b.onCite &&
    a.ranges.length === b.ranges.length &&
    a.ranges.every(([from, to], i) => from === b.ranges[i]![0] && to === b.ranges[i]![1]),
);

const ReplyRowActions = memo(function ReplyRowActions({
  entry,
  onEdit,
  onFavorite,
  submitting,
  bookmarkUnavailable,
}: {
  entry: SelectionQuoteEntry;
  onEdit: (entry: SelectionQuoteEntry, focusSymbol: boolean) => void;
  onFavorite: (entry: SelectionQuoteEntry) => void;
  submitting: boolean;
  bookmarkUnavailable: string | undefined;
}) {
  const gt = useGT();
  return (
    <span className="flex text-muted-foreground">
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        title={gt`Change`}
        aria-label={gt`Change`}
        disabled={submitting}
        onClick={() => onEdit(entry, false)}
      >
        <PenLineIcon />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-pressed={entry.favorite}
        aria-label={gt`Favorite this quote to keep it at the top`}
        title={gt`Favorite: keep this quote at the top of the list`}
        disabled={submitting}
        onClick={() => onFavorite(entry)}
      >
        <StarIcon className={entry.favorite ? "fill-current" : undefined} />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        title={bookmarkUnavailable ?? gt`Bookmark`}
        aria-label={gt`Bookmark`}
        disabled={submitting || !!bookmarkUnavailable}
        onClick={() => onEdit(entry, true)}
      >
        <BookmarkIcon />
      </Button>
    </span>
  );
});

type BookmarkPreview = {
  entry: SelectionQuoteEntry;
  drag: Pick<ReturnType<typeof useDraggable>, "setActivatorNodeRef" | "listeners">;
};
const BookmarkOption = memo(function BookmarkOption(props: {
  id: string;
  entry: SelectionQuoteEntry;
  index: number;
  selected: boolean;
  canMove: boolean;
  citeDisabled: boolean;
  onCite: (event: ReactMouseEvent<HTMLButtonElement>, entry: SelectionQuoteEntry) => void;
}) {
  const { entry, index, canMove } = props;
  const label = selectionQuoteLabel(entry);
  const drag = useDraggable({ id: selectionQuoteKey(entry), disabled: !canMove, data: { index } });
  const drop = useDroppable({ id: selectionQuoteKey(entry), disabled: !canMove });
  return (
    <span
      ref={drop.setNodeRef}
      id={props.id}
      role="option"
      aria-selected={props.selected}
      className={cn(
        "relative flex shrink-0 max-w-full items-center rounded-full aria-selected:bg-accent aria-selected:ring-inset aria-selected:ring-1 aria-selected:ring-ring",
        drag.isDragging && "opacity-30",
      )}
    >
      {drop.isOver && !drag.isDragging && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 w-0.5 rounded-full bg-primary",
            (drag.active?.data.current?.index ?? index) < index ? "-end-0.5" : "-start-0.5",
          )}
        />
      )}
      <PreviewCardTrigger
        payload={{ entry, drag }}
        delay={150}
        render={
          <Button
            ref={drag.setNodeRef}
            type="button"
            size="xs-pill"
            variant="glass"
            className="min-w-0 max-w-full cursor-default"
            aria-label={label}
            disabled={props.citeDisabled}
            onClick={(event) => props.onCite(event, entry)}
          >
            <span aria-hidden="true" className="max-w-40 truncate">
              <BookmarkGlyph symbol={entry.bookmark ?? ""} />
            </span>
          </Button>
        }
      />
    </span>
  );
});
function BookmarkPopup(
  props: BookmarkPreview & {
    canMove: boolean;
    editDisabled: boolean;
    editTitle: string;
    onEdit: () => void;
    onDelete: () => void;
  },
) {
  const gt = useGT();
  const { drag, entry, canMove } = props;
  const label = selectionQuoteLabel(entry);
  return (
    <PreviewCardPopup sideOffset={3} data-quote-bookmark-preview="">
      <div className="flex max-w-[min(24rem,85vw)] items-start gap-1 p-1">
        {canMove && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            ref={drag.setActivatorNodeRef}
            {...drag.listeners}
            className="touch-none cursor-grab active:cursor-grabbing"
            title={gt`Drag to reorder`}
            aria-label={gt`${{ label }} · Drag to reorder`}
          >
            <GripVerticalIcon />
          </Button>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title={props.editTitle}
          aria-label={gt`Change`}
          disabled={props.editDisabled}
          onClick={props.onEdit}
        >
          <PenLineIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-destructive"
          title={gt`Remove bookmark`}
          aria-label={gt`Remove bookmark`}
          disabled={props.editDisabled}
          onClick={props.onDelete}
        >
          <Trash2Icon />
        </Button>
        <span className="max-h-48 min-w-0 overflow-y-auto px-1 py-0.5 text-sm wrap-anywhere whitespace-pre-wrap">
          {entry.text}
        </span>
      </div>
    </PreviewCardPopup>
  );
}

function HighlightedLabel({
  label,
  ranges,
}: {
  label: string;
  ranges: SelectionQuoteMatch["ranges"];
}) {
  if (ranges.length === 0) return <span className="min-w-0 truncate">{label}</span>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(label.slice(cursor, start));
    parts.push(
      <mark key={start} className="rounded-sm bg-foreground/15 text-foreground">
        {label.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < label.length) parts.push(label.slice(cursor));
  return <span className="min-w-0 truncate">{parts}</span>;
}
