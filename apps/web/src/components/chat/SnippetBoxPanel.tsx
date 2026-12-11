import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ThumbsUpIcon,
  ThumbsDownIcon,
  BookmarkIcon,
  CheckIcon,
  CopyIcon,
  CornerDownLeftIcon,
  CornerDownRightIcon,
  PencilIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import {
  resolveComposerDraftKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "~/composerDraftStore";
import { assistantCitationNavigation } from "~/lib/assistantCitationNavigation";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import {
  selectThreadSnippets,
  useSnippetBoxStore,
  type SessionSnippet,
} from "~/state/snippetBoxStore";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Badge } from "../ui/badge";
import { usePassageFeedbackStore, emptyFeedback } from "~/state/passageFeedbackStore";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { SnippetTitleField } from "./SnippetTitleField";
import { AssistantCitationCommentEditor } from "./AssistantCitationCommentEditor";

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

const CitationJumpBody = memo(function CitationJumpBody({
  citation,
  hasTitle,
  wrap = false,
}: {
  readonly citation: AssistantCitation;
  readonly hasTitle: boolean;
  readonly wrap?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const sourceThread = useQuietThreadShell(
    scopeThreadRef(citation.environmentId, citation.threadId),
  );
  const quote = flat(citation.text);
  const comment = citation.comment?.trim();

  const handleJump = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    void navigate(assistantCitationNavigation(citation, sourceThread));
  };

  return (
    <button
      type="button"
      onClick={handleJump}
      aria-label={comment ? gt`Jump to message: ${{ comment }}` : gt`Jump to message: ${{ quote }}`}
      className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 text-left focus-visible:outline-none"
    >
      {comment ? (
        <>
          <span className="block truncate text-xs text-muted-foreground">
            <T>
              &ldquo;<Var>{quote}</Var>&rdquo;
            </T>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
            <CornerDownRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className={wrap ? "whitespace-pre-wrap break-words min-w-0" : "truncate"}>
              {comment}
            </span>
          </span>
        </>
      ) : (
        <>
          {!hasTitle && (
            <span className="block text-2xs font-medium text-muted-foreground">
              <T>Message</T>
            </span>
          )}
          <span className="block truncate text-sm text-foreground/90">
            <T>
              &ldquo;<Var>{quote}</Var>&rdquo;
            </T>
          </span>
        </>
      )}
    </button>
  );
});

export const SnippetBoxPanel = memo(function SnippetBoxPanel({
  threadRef,
  composerDraftTarget,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | null;
}) {
  const gt = useGT();
  const snippets = useSnippetBoxStore((state) =>
    selectThreadSnippets(state.byThreadKey, threadRef),
  );
  const [tab, setTab] = useState("snippets");
  const feedback = usePassageFeedbackStore(
    (state) => state.byThread[scopedThreadKey(threadRef)] ?? emptyFeedback,
  );
  const addSnippet = useSnippetBoxStore((state) => state.addSnippet);
  const updateSnippet = useSnippetBoxStore((state) => state.updateSnippet);
  const removeSnippet = useSnippetBoxStore((state) => state.removeSnippet);
  const clearSnippets = useSnippetBoxStore((state) => state.clearSnippets);

  const naming = useSnippetBoxStore((state) => state.naming);
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingCitationId, setEditingCitationId] = useState<string | null>(null);
  const [editingManualId, setEditingManualId] = useState<string | null>(null);
  const [manualEditDraft, setManualEditDraft] = useState("");
  const noteInputRef = useRef<HTMLTextAreaElement>(null);

  const syncInputHeight = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };

  const submitDraft = () => {
    const added = addSnippet(threadRef, { text: draft, source: "manual" });
    if (!added) return;
    setDraft("");
    if (noteInputRef.current) {
      noteInputRef.current.style.height = "auto";
    }
  };

  const handleDraftKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitDraft();
    }
  };

  const handleCopy = async (snippet: SessionSnippet) => {
    try {
      await navigator.clipboard.writeText(
        snippet.citation ? serializeAssistantCitation(snippet.citation) : snippet.text,
      );
      setCopiedId(snippet.id);
      setTimeout(() => {
        setCopiedId((current) => (current === snippet.id ? null : current));
      }, 1400);
    } catch {
      toastManager.add({
        title: gt`Could not copy snippet`,
        type: "error",
      });
    }
  };

  const handleAddToChat = (snippet: SessionSnippet) => {
    const target: ComposerThreadTarget = composerDraftTarget ?? threadRef;
    const store = useComposerDraftStore.getState();
    const draftKey = resolveComposerDraftKey(store, target);
    const existing = draftKey ? (store.draftsByThreadKey[draftKey]?.prompt ?? "") : "";
    const payload = snippet.citation
      ? `${serializeAssistantCitation(snippet.citation)} `
      : snippet.text;
    const separator =
      existing.trim().length > 0
        ? existing.endsWith(" ") || existing.endsWith("\n")
          ? ""
          : " "
        : "";
    store.setPrompt(target, `${existing}${separator}${payload}`);
    toastManager.add({
      title: snippet.citation ? gt`Added citation to chat` : gt`Added note to chat`,
      type: "success",
    });
  };

  const startManualEdit = (snippet: SessionSnippet) => {
    setEditingManualId(snippet.id);
    setManualEditDraft(snippet.text);
  };

  const commitManualEdit = (snippetId: string) => {
    updateSnippet(threadRef, snippetId, { text: manualEditDraft });
    setEditingManualId(null);
    setManualEditDraft("");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex items-center justify-between px-3 pt-2">
        <ToggleGroup
          aria-label={gt`Saved items`}
          value={[tab]}
          onValueChange={([next]) => {
            if (next) setTab(next);
          }}
        >
          <Toggle value="snippets">
            {gt`Snippets`}
            <Badge size="sm" variant="secondary">
              {snippets.length}
            </Badge>
          </Toggle>
          <Toggle value="feedback">
            {gt`Feedback`}
            <Badge size="sm" variant="secondary">
              {feedback.length}
            </Badge>
          </Toggle>
        </ToggleGroup>
        {tab === "snippets" && snippets.length > 0 && (
          <Button
            type="button"
            variant="ghost-destructive"
            size="xs"
            onClick={() => clearSnippets(threadRef)}
          >
            <T>Clear all</T>
          </Button>
        )}
      </div>
      {tab === "feedback" ? (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-2 p-3">
            {feedback.length === 0 && (
              <Empty>
                <EmptyTitle>{gt`No feedback yet`}</EmptyTitle>
                <EmptyDescription>{gt`Select a passage and choose a rating under More actions.`}</EmptyDescription>
              </Empty>
            )}
            {feedback.map(({ id, citation, rating }) => (
              <article key={id} className="rounded-xl bg-secondary/50 px-3 py-2">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {rating === "helpful" ? (
                    <ThumbsUpIcon className="size-3" />
                  ) : (
                    <ThumbsDownIcon className="size-3" />
                  )}
                  {rating === "helpful" ? gt`Helpful` : gt`Unhelpful`}
                  <Button
                    className="ms-auto"
                    variant="ghost-destructive"
                    size="icon-xs"
                    aria-label={gt`Remove feedback`}
                    onClick={() => usePassageFeedbackStore.getState().remove(citation, id)}
                  >
                    <XIcon />
                  </Button>
                </div>
                <CitationJumpBody citation={citation} hasTitle wrap />
              </article>
            ))}
          </div>
        </ScrollArea>
      ) : (
        <>
          {/* O3: compact single-line bar that auto-expands on Shift+Enter, zero resize handle */}
          <div className="px-3 pt-2.5 pb-1.5">
            <div className="flex items-start gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 transition-colors focus-within:border-ring/60">
              <PlusIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <textarea
                ref={noteInputRef}
                value={draft}
                rows={1}
                onChange={(event) => {
                  setDraft(event.target.value);
                  syncInputHeight(event.currentTarget);
                }}
                onKeyDown={handleDraftKeyDown}
                placeholder={gt`Add a note...`}
                aria-label={gt`Add a note or snippet`}
                className="min-h-[20px] flex-1 resize-none bg-transparent text-xs leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              {draft.trim().length > 0 ? (
                <button
                  type="button"
                  onClick={submitDraft}
                  aria-label={gt`Add note`}
                  className="mt-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90"
                >
                  <CornerDownLeftIcon className="size-3" aria-hidden />
                </button>
              ) : null}
            </div>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            {snippets.length === 0 ? (
              <div className="p-6">
                <Empty>
                  <EmptyMedia variant="icon">
                    <BookmarkIcon className="size-4" />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>Session box is empty</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>Highlight any text in chat and click Save, or type a note above.</T>
                  </EmptyDescription>
                </Empty>
              </div>
            ) : (
              <div className="flex flex-col gap-2 p-3 pt-1.5">
                {snippets.map((snippet) => {
                  const isEditingThis =
                    editingCitationId === snippet.id || editingManualId === snippet.id;
                  const comment = snippet.citation?.comment?.trim();

                  if (editingManualId === snippet.id) {
                    return (
                      <article
                        key={snippet.id}
                        className="flex flex-col gap-1.5 rounded-xl border border-ring/50 bg-card p-2.5"
                      >
                        <textarea
                          value={manualEditDraft}
                          onChange={(event) => setManualEditDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter" && !event.shiftKey) {
                              event.preventDefault();
                              commitManualEdit(snippet.id);
                            } else if (event.key === "Escape") {
                              event.preventDefault();
                              setEditingManualId(null);
                            }
                          }}
                          rows={3}
                          className="w-full resize-none bg-transparent text-xs leading-relaxed text-foreground focus:outline-none"
                          autoFocus
                        />
                        <div className="flex justify-end gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => setEditingManualId(null)}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={manualEditDraft.trim().length === 0}
                            onClick={() => commitManualEdit(snippet.id)}
                          >
                            <T>Save</T>
                          </Button>
                        </div>
                      </article>
                    );
                  }

                  return (
                    <PreviewCard key={snippet.id}>
                      <article className="group relative rounded-xl bg-secondary/50 px-3 py-2 transition-colors hover:bg-secondary/80">
                        {snippet.title && (
                          <div
                            className={
                              editingTitle === snippet.id
                                ? ""
                                : "group-hover:pe-28 group-focus-within:pe-28"
                            }
                          >
                            <SnippetTitleField
                              title={snippet.title}
                              pending={snippet.id in naming}
                              doubleClick
                              editing={editingTitle === snippet.id}
                              onEditing={(editing) => setEditingTitle(editing ? snippet.id : null)}
                              onCommit={(title) => updateSnippet(threadRef, snippet.id, { title })}
                            />
                          </div>
                        )}
                        <PreviewCardTrigger
                          delay={250}
                          closeDelay={80}
                          render={<div className="min-w-0 pr-1" />}
                        >
                          {snippet.citation ? (
                            <CitationJumpBody
                              citation={snippet.citation}
                              hasTitle={!!snippet.title}
                            />
                          ) : (
                            <div className="flex flex-col gap-0.5">
                              {!snippet.title && (
                                <span className="block text-2xs font-medium text-muted-foreground">
                                  <T>Note</T>
                                </span>
                              )}
                              <span className="block truncate text-sm text-foreground">
                                {flat(snippet.text)}
                              </span>
                            </div>
                          )}
                        </PreviewCardTrigger>

                        {/* In-card hover action controls (V3 style) */}
                        <div
                          className={cn(
                            "absolute top-1.5 right-1.5 flex items-center gap-0.5 rounded-lg border border-border/80 bg-popover/95 px-1 py-0.5 shadow-sm backdrop-blur-sm transition-opacity",
                            editingTitle === snippet.id
                              ? "hidden"
                              : isEditingThis
                                ? "opacity-100"
                                : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
                          )}
                        >
                          {snippet.citation ? (
                            <Popover
                              open={editingCitationId === snippet.id}
                              onOpenChange={(open) =>
                                setEditingCitationId(open ? snippet.id : null)
                              }
                            >
                              <SharedTooltipTrigger
                                render={
                                  <PopoverTrigger
                                    render={
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label={comment ? gt`Edit caption` : gt`Add caption`}
                                      />
                                    }
                                  />
                                }
                                label={comment ? gt`Edit caption` : gt`Add caption`}
                              >
                                <PencilIcon className="size-3" aria-hidden />
                              </SharedTooltipTrigger>
                              {editingCitationId === snippet.id ? (
                                <PopoverPopup
                                  side="bottom"
                                  align="end"
                                  width="md"
                                  padding="compact"
                                  aria-label={gt`Edit snippet caption`}
                                >
                                  <AssistantCitationCommentEditor
                                    citation={snippet.citation}
                                    onSubmit={(nextComment) => {
                                      updateSnippet(threadRef, snippet.id, {
                                        comment: nextComment,
                                      });
                                      setEditingCitationId(null);
                                      return true;
                                    }}
                                    onCancel={() => setEditingCitationId(null)}
                                  />
                                </PopoverPopup>
                              ) : null}
                            </Popover>
                          ) : snippet.messageId ? null : (
                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={gt`Edit note`}
                                  onClick={() => startManualEdit(snippet)}
                                />
                              }
                              label={gt`Edit note`}
                            >
                              <PencilIcon className="size-3" aria-hidden />
                            </SharedTooltipTrigger>
                          )}

                          <SharedTooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Add to chat`}
                                onClick={() => handleAddToChat(snippet)}
                              />
                            }
                            label={gt`Add to chat`}
                          >
                            <CornerDownLeftIcon className="size-3" aria-hidden />
                          </SharedTooltipTrigger>

                          <SharedTooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Copy snippet`}
                                onClick={() => void handleCopy(snippet)}
                              />
                            }
                            label={copiedId === snippet.id ? gt`Copied` : gt`Copy`}
                          >
                            {copiedId === snippet.id ? (
                              <CheckIcon className="size-3 text-success" aria-hidden />
                            ) : (
                              <CopyIcon className="size-3" aria-hidden />
                            )}
                          </SharedTooltipTrigger>

                          <SharedTooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost-destructive"
                                size="icon-xs"
                                aria-label={gt`Delete snippet`}
                                onClick={() => removeSnippet(threadRef, snippet.id)}
                              />
                            }
                            label={gt`Delete`}
                          >
                            <XIcon className="size-3" aria-hidden />
                          </SharedTooltipTrigger>
                        </div>
                      </article>

                      {/* Devin-style full-text hover reveal */}
                      <PreviewCardPopup side="top" align="start" className="w-80">
                        <div className="p-3 text-xs leading-relaxed">
                          <div className="mb-1 text-2xs font-medium text-muted-foreground">
                            {snippet.title ?? (snippet.citation ? <T>Message</T> : <T>Note</T>)}
                          </div>
                          {comment ? (
                            <>
                              <div className="mb-1.5 whitespace-pre-wrap text-sm font-medium text-foreground">
                                {comment}
                              </div>
                              <div className="whitespace-pre-wrap text-xs text-muted-foreground">
                                <T>
                                  &ldquo;<Var>{snippet.citation?.text ?? snippet.text}</Var>&rdquo;
                                </T>
                              </div>
                            </>
                          ) : (
                            <div className="whitespace-pre-wrap text-xs text-foreground/90">
                              {snippet.citation ? (
                                <T>
                                  &ldquo;<Var>{snippet.citation.text}</Var>&rdquo;
                                </T>
                              ) : (
                                snippet.text
                              )}
                            </div>
                          )}
                        </div>
                      </PreviewCardPopup>
                    </PreviewCard>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </>
      )}
    </div>
  );
});
