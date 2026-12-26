import { useGT, T } from "gt-react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { SpaceAtomContext, SpaceMediaWritableContext } from "./SpaceAtomView";
import { type SpaceBlock, type SpaceBlockId } from "@t2code/contracts/spaces";
import { Button } from "~/components/ui/button";
import { SpaceEditorAdapter, type SpaceEditorBatch } from "./adapter";
import type { SpaceImageUploads } from "@t2code/client-runtime/spaces";
import type { SpaceEditorBridge } from "./editorBridge";
import { SpaceMentionContext } from "./SpaceMentionControls";
import type { SpaceMentionController } from "./mentions";
import { SpaceDocumentSkeleton } from "./SpaceSkeletons";
import { EditorSurface, EmbeddedSurface } from "./SpaceEditorSurface";
import { syncedPasteExtension } from "./synced/syncedPaste";
import { spaceMarkdownPasteExtension } from "./spaceMarkdownPaste";
import { spaceTableKeymap } from "./tables/tableKeymap";
import {
  setAgentHighlights,
  setNotSyncedMarks,
  spaceAgentHighlightsExtension,
} from "./agentHighlights";
import { AskAgentHint } from "./SpaceEditorAskAgent";
import { SpaceEditorAdapterContext, withSpaceNodeViews } from "./spaceNodeViews";
import {
  SpaceBookmarkPreviewContext,
  type SpaceBookmarkPreview,
} from "./bookmarks/bookmarkPreview";
import { spaceCodeHighlight } from "./spaceCodeHighlight";
import { editorCapabilities, type SpaceEditorParts } from "./spaceEditorSupport";
import { BubbleLayer, SlashLayer } from "./SpaceEditorLayers";
import type { SlashDatabaseCreate, SpaceBlockFeatures } from "./spaceSlashItems";
import { SpaceMentionLayer } from "./SpaceMentionLayer";
import { SpaceMediaIntake } from "./spaceMediaIntake";
import { spaceMediaDropExtension } from "./spaceMediaDrop";
import { SpaceUploadStatus } from "./SpaceUploadStatus";
import { Latest } from "./latest";
import { spaceCommentsPlugin } from "./comments/commentsPlugin";
import type { SpaceCommentsController } from "./comments/commentsController";
import { SpaceCommentsLayer } from "./comments/SpaceCommentsLayer";
import "./editor.css";

const NO_BLOCKS: ReadonlySet<SpaceBlockId> = new Set();

const spacePlaceholder = Extension.create({
  name: "spacePlaceholder",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        props: {
          decorations(state) {
            const { $from, empty } = state.selection;
            if (!empty || !editor.isEditable || $from.depth === 0) return null;
            const node = $from.parent;
            if (node.type.name !== "paragraph" || node.content.size > 0) return null;
            return DecorationSet.create(state.doc, [
              Decoration.node($from.before(), $from.after(), { class: "is-empty" }),
            ]);
          },
        },
      }),
    ];
  },
});

function createSpaceSessionDispatch(
  adapter: SpaceEditorAdapter,
  bridge: SpaceEditorBridge | undefined,
  onBatch: ((batch: SpaceEditorBatch) => void) | undefined,
) {
  return Extension.create({
    name: "spaceSessionDispatch",
    dispatchTransaction({ transaction }) {
      const editor = this.editor;
      if (editor.isDestroyed) return;
      const before = editor.state;
      const result = bridge
        ? bridge.apply(before, transaction)
        : before.applyTransaction(transaction);
      if (result.state === before) {
        if (transaction.docChanged) editor.view.updateState(before);
        return;
      }
      editor.emit("beforeTransaction", { editor, transaction, nextState: result.state });
      editor.view.updateState(result.state);
      editor.emit("transaction", {
        editor,
        transaction,
        appendedTransactions: result.transactions.slice(1),
      });
      if (!before.selection.eq(result.state.selection))
        editor.emit("selectionUpdate", { editor, transaction });
      const focus = result.transactions.findLast((tr) => tr.getMeta("focus") || tr.getMeta("blur"));
      if (focus?.getMeta("focus")) {
        editor.isFocused = true;
        editor.emit("focus", {
          editor,
          event: focus.getMeta("focus").event,
          transaction: focus,
        });
      }
      if (focus?.getMeta("blur")) {
        editor.isFocused = false;
        editor.emit("blur", {
          editor,
          event: focus.getMeta("blur").event,
          transaction: focus,
        });
      }
      if (!before.doc.eq(result.state.doc)) {
        onBatch?.(adapter.batch(result.state));
        editor.emit("update", {
          editor,
          transaction,
          appendedTransactions: result.transactions.slice(1),
        });
      }
    },
  });
}

export function SpaceEditor({
  adapter,
  bridge,
  editable = true,
  mediaEditable = false,
  onBatch,
  onMoveBlocks,
  targetBlockId,
  current,
  sourceOwner,
  images,
  renderChild,
  mentions,
  onOpenSource,
  onOpenThread,
  onCreatePage,
  onCreateDatabase,
  blockFeatures,
  onBookmarkPreview,
  comments,
  agentChanges,
  notInGoogleDoc,
  embedded = false,
}: {
  /** A synced copy's editor inside another editor: no toolbar, handle or page-level controls. */
  readonly embedded?: boolean;
  readonly onCreatePage?: ((blockId: SpaceBlockId | null) => void) | undefined;
  readonly onCreateDatabase?: SlashDatabaseCreate | undefined;
  readonly blockFeatures?: SpaceBlockFeatures | undefined;
  /** Fetches a bookmark's title and description; absent where the page may not fetch (shared pages). */
  readonly onBookmarkPreview?: SpaceBookmarkPreview | undefined;
  /** Per-viewer comment highlights and popovers; absent where comments are unavailable (shared pages). */
  readonly comments?: SpaceCommentsController | undefined;
  readonly mentions?: SpaceMentionController | null;
  readonly onOpenSource?: (
    target: import("@t2code/client-runtime/spaces").SpacePageNavigationTarget,
  ) => void;
  /** Opens the session a mention chip names. */
  readonly onOpenThread?: ((thread: ScopedThreadRef) => void) | undefined;
  readonly images?: SpaceImageUploads;
  readonly targetBlockId?: SpaceBlockId | undefined;
  /** Blocks agents changed since the viewer last looked; shown with a soft highlight. */
  readonly agentChanges?: ReadonlySet<SpaceBlockId> | undefined;
  /** Blocks of a synced page that its Google Doc does not have. */
  readonly notInGoogleDoc?: ReadonlySet<SpaceBlockId> | undefined;
  readonly current?: (() => boolean) | undefined;
  readonly sourceOwner?: { current(): boolean } | null | undefined;
  readonly renderChild?: ((block: SpaceBlock, captionInEditor?: boolean) => ReactNode) | undefined;
  readonly onMoveBlocks?: ((state: import("@tiptap/pm/state").EditorState) => void) | undefined;
  readonly adapter: SpaceEditorAdapter;
  readonly bridge?: SpaceEditorBridge;
  readonly editable?: boolean;
  readonly mediaEditable?: boolean;
  readonly onBatch?: (batch: SpaceEditorBatch) => void;
}) {
  const gt = useGT();
  const hint = gt`Type / for blocks, @ to mention a page or session.`;
  const [latest] = useState(() => new Latest({ current, sourceOwner }));
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Point the stable media intake at the latest source ownership callbacks.
  useLayoutEffect(() => {
    latest.set({ current, sourceOwner });
  });
  // oxlint-disable-next-line t2code/no-manual-memo -- the intake owns the upload queue and must keep one identity per bridge.
  const intake = useMemo(
    () =>
      images && bridge && !embedded
        ? new SpaceMediaIntake({
            owner: images,
            key: bridge.controller.session.key,
            insertion: (view, anchorId) =>
              bridge.imageInsertion(
                () => view.state,
                view.dispatch,
                () => {
                  const { current: isCurrent, sourceOwner: owner } = latest.get();
                  return !view.isDestroyed && owner?.current() === true && isCurrent?.() === true;
                },
                anchorId,
              ),
            writable: () => bridge.canEditMedia(),
            available: () => bridge.canEditMedia() && bridge.canStructure(),
            structure: () =>
              bridge.canStructure() ? "ready" : bridge.canEdit() ? "saving" : "blocked",
            onStructureChange: bridge.controller.subscribe,
            save: () => bridge.controller.save(),
            dropEmptyParagraph: (view, blockId) => {
              let empty = false;
              view.state.doc.forEach((node) => {
                if (
                  node.attrs.block?.id === blockId &&
                  node.type.name === "paragraph" &&
                  node.content.size === 0
                )
                  empty = true;
              });
              if (empty) adapter.remove(blockId)(view.state, view.dispatch);
            },
          })
        : null,
    [images, bridge, adapter, embedded, latest],
  );

  const editor = useEditor(
    {
      extensions: [
        ...(intake ? [spaceMediaDropExtension(intake)] : []),
        ...(!embedded && blockFeatures?.synced ? [syncedPasteExtension(adapter)] : []),
        ...(embedded
          ? []
          : [spaceMarkdownPasteExtension(adapter, { tables: blockFeatures?.tables === true })]),
        spaceTableKeymap,
        spaceAgentHighlightsExtension(),
        ...withSpaceNodeViews(adapter.extensions()),
        spacePlaceholder,
        spaceCodeHighlight(),
        ...(comments
          ? [
              Extension.create({
                name: "spaceComments",
                addProseMirrorPlugins: () => [spaceCommentsPlugin(comments)],
              }),
            ]
          : []),
        createSpaceSessionDispatch(adapter, bridge, onBatch),
      ],
      content: adapter.document.toJSON(),
      immediatelyRender: false,
      editable,
      editorProps: {
        attributes: { role: "textbox", "aria-label": gt`Page editor`, "aria-multiline": "true" },
      },
    },
    [adapter, bridge, intake],
  );
  // Layout phase so permission lands before the first paint that reads canEdit().
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Push destination edit permission into the external bridge before the editor view reads it.
  useLayoutEffect(() => {
    bridge?.setWritable(editable, mediaEditable);
  }, [bridge, editable, mediaEditable]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Synchronize the mounted editor view with the shared document and destination edit permission.
  useEffect(() => {
    if (!editor) return;
    const synchronize = () => {
      if (editor.isDestroyed) return;
      if (bridge) {
        const next = bridge.synchronize(editor.state);
        if (next !== editor.state) editor.view.updateState(next);
      }
      const allowed = editable && (bridge?.canEdit() ?? true);
      if (editor.isEditable !== allowed) editor.setEditable(allowed, false);
      // Permission lives outside the editor state, so announce it for the state selectors.
      editor.emit("transaction", {
        editor,
        transaction: editor.state.tr,
        appendedTransactions: [],
      });
    };
    synchronize();
    return bridge?.controller.subscribe(synchronize);
  }, [editor, bridge, editable]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Attaches the external comment controller to the mounted editor view.
  useEffect(() => {
    if (!editor || !comments) return;
    return comments.attach(editor.view);
  }, [editor, comments]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Hands the agent-changed block ids to the mounted ProseMirror view, which keeps them as decorations.
  useEffect(() => {
    if (editor) setAgentHighlights(editor, agentChanges ?? NO_BLOCKS);
  }, [editor, agentChanges]);
  const notInDocLabel = gt`Not synced with the Google Doc`;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Hands the ids of blocks outside the Google Doc to the mounted ProseMirror view, as above.
  useEffect(() => {
    if (editor) setNotSyncedMarks(editor, notInGoogleDoc ?? NO_BLOCKS, notInDocLabel);
  }, [editor, notInGoogleDoc, notInDocLabel]);
  const shell = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor || editor.isDestroyed) return null;
      const state = editor.state;
      const caps = editorCapabilities(bridge, editable, !!onMoveBlocks);
      const first = state.doc.firstChild;
      return {
        ...caps,
        empty: state.doc.childCount === 0,
        blank:
          state.doc.childCount === 0 ||
          (state.doc.childCount === 1 &&
            first?.type.name === "paragraph" &&
            first.content.size === 0),
        reveal:
          bridge && targetBlockId
            ? bridge.revealBlock(
                state,
                { ...adapter.target, blockId: targetBlockId },
                () => sourceOwner?.current() === true && current?.() === true,
              ).status
            : null,
      };
    },
  });
  const reveal = shell?.reveal ?? null;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Reveal a current URL/panel block target once in the already loaded PM view without replacing its draft.
  useEffect(() => {
    if (!editor || !bridge || editor.isDestroyed) return;
    const result = bridge.revealNavigation(
      editor,
      editor.state,
      targetBlockId ? { ...adapter.target, blockId: targetBlockId } : null,
      sourceOwner,
      () => current?.() === true,
    );
    if (result?.transaction && sourceOwner?.current() && current?.())
      editor.view.dispatch(result.transaction);
    // `reveal` is a trigger: the target can finish loading without any other dependency changing.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [adapter, bridge, current, editor, reveal, sourceOwner, targetBlockId]);
  if (!editor || !shell) return <SpaceDocumentSkeleton />;
  const parts: SpaceEditorParts = { editor, adapter, bridge, editable };
  const canReadSource = () => sourceOwner?.current() === true && current?.() === true;
  const revealTarget = (focus = false) => {
    if (!bridge || !targetBlockId || editor.isDestroyed) return;
    const result = bridge.revealBlock(
      editor.state,
      { ...adapter.target, blockId: targetBlockId },
      canReadSource,
    );
    if (result.status === "loaded") {
      if (result.transaction && sourceOwner?.current() && current?.())
        editor.view.dispatch(result.transaction);
      if (focus && sourceOwner?.current() && current?.()) editor.view.focus();
    }
  };
  const media = intake && mediaEditable ? intake : undefined;
  const content = (
    <>
      {shell.empty && shell.writable ? (
        <p className="pointer-events-none absolute text-muted-foreground/60">{hint}</p>
      ) : null}
      {comments ? <SpaceCommentsLayer controller={comments} /> : null}
      <BubbleLayer {...parts} comments={comments}>
        <SlashLayer
          {...parts}
          onCreatePage={onCreatePage}
          onCreateDatabase={onCreateDatabase}
          blockFeatures={blockFeatures}
          media={media}
        >
          <SpaceMentionLayer {...parts} mentions={mentions} current={canReadSource}>
            <EditorContent
              editor={editor}
              className={`whitespace-pre-wrap break-words [&_.tiptap]:outline-none ${embedded ? "[&_.tiptap]:min-h-6" : "min-h-40 [&_.tiptap]:min-h-40"}`}
            />
          </SpaceMentionLayer>
        </SlashLayer>
      </BubbleLayer>
      {!embedded && shell.blank && shell.writable ? (
        <ul className="mt-6 space-y-1 text-sm text-muted-foreground" data-space-empty-hints="">
          <li>
            <T>
              Type <kbd>/</kbd> to add a heading, list, image or other block.
            </T>
          </li>
          <li>
            <T>
              Type <kbd>@</kbd> to mention a page, a block or a session.
            </T>
          </li>
          <li>
            <AskAgentHint adapter={adapter} />
          </li>
        </ul>
      ) : null}
    </>
  );
  const mentionContext =
    (mentions && onOpenSource) || onOpenThread
      ? {
          owner: mentions ?? null,
          current: canReadSource,
          onOpen: onOpenSource ?? (() => {}),
          onOpenThread,
        }
      : null;
  return (
    <section
      aria-label={embedded ? gt`Synced block contents` : gt`Page contents`}
      className="space-y-2"
      data-space-editor=""
      style={{ "--space-placeholder": JSON.stringify(hint) } as CSSProperties}
      {...(embedded ? { "data-space-nested-editor": "" } : {})}
    >
      {intake && images && bridge ? (
        <SpaceUploadStatus
          owner={images}
          intake={intake}
          pageKey={bridge.controller.session.key}
          insertion={() =>
            bridge.imageInsertion(() => editor.state, editor.view.dispatch, canReadSource)
          }
          writable={shell.writable && mediaEditable}
        />
      ) : null}
      {targetBlockId && reveal === "loaded" ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={!current?.()}
          onClick={() => revealTarget(true)}
        >
          <T>Show linked block</T>
        </Button>
      ) : null}
      {targetBlockId && reveal === "not-loaded" ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>The linked block isn't on this part of the page.</T>
        </p>
      ) : null}
      {!shell.complete && !embedded ? (
        <p className="text-sm text-muted-foreground">
          <T>Only part of this page is loaded. Use Load more below to see the rest.</T>
        </p>
      ) : null}
      <SpaceEditorAdapterContext.Provider value={adapter}>
        <SpaceBookmarkPreviewContext.Provider value={onBookmarkPreview}>
          <SpaceAtomContext.Provider value={renderChild}>
            <SpaceMentionContext.Provider value={mentionContext}>
              <SpaceMediaWritableContext.Provider value={mediaEditable && shell.writable}>
                {embedded ? (
                  <EmbeddedSurface>{content}</EmbeddedSurface>
                ) : (
                  <EditorSurface
                    {...parts}
                    structure={shell.structure}
                    mediaEditable={mediaEditable}
                    media={media}
                    onMoveBlocks={onMoveBlocks}
                    comments={comments}
                  >
                    {content}
                  </EditorSurface>
                )}
              </SpaceMediaWritableContext.Provider>
            </SpaceMentionContext.Provider>
          </SpaceAtomContext.Provider>
        </SpaceBookmarkPreviewContext.Provider>
      </SpaceEditorAdapterContext.Provider>
    </section>
  );
}
