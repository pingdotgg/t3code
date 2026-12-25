import { mSource as m, msg, T, useGT } from "gt-react";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { SpaceBlockId, type SpaceBlock, type SpaceDatabaseBlock } from "@t2code/contracts/spaces";
import { buildThreadRouteParams } from "../threadRoutes";
import type { SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import { isKnownSpaceBlock, isSpaceDatabaseBlock } from "@t2code/client-runtime/spaces";
import {
  DatabaseBlockHostProvider,
  type DatabaseBlockHost,
} from "./databases/blocks/DatabaseBlockHost";
import { createDatabaseBlock } from "./databases/blocks/createDatabase";
import { useBookmarkPreview } from "./bookmarks/previewRunner";
import { LinkedViewDialog } from "./databases/blocks/LinkedViewDialog";
import { databasePorts } from "./databases/data/ports";
import { Latest } from "./latest";
import { useSpaceReferenceController } from "./useSpaceReferences";
import { SpaceSourceOpen } from "./SpaceSourceOpen";
import { Button } from "../components/ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { toastManager } from "../components/ui/toast";
import { createAutosave } from "./draftStore";
import { spacesEnvironment } from "../state/spaces";
import { randomUUID } from "../lib/utils";
import { SpaceMentionController } from "./mentions";
import { SpaceEditorBridge } from "./editorBridge";
import type { SpaceSavedHistoryHandle } from "./savedHistory";
import { spaceImages } from "./imageRuntime";
import { SpaceMediaBlock } from "./SpaceMediaBlock";
import { SpaceChildPageRow } from "./SpaceAtomView";
import { SpaceEditor } from "./SpaceEditor";
import { useSpaceComments } from "./comments/useSpaceComments";
import { plain } from "./SpaceStructureControls";
import { placementAfterBlock } from "./pagePlacement";
import type { SpaceBlockMoveProof } from "@t2code/client-runtime/spaces";
import { useEnvironment } from "../state/environments";
import { spaceRootReorder, spaceDocuments } from "./sessionRuntime";
import type { SpaceDocumentController } from "./documentController";
import { SpaceDocumentSkeleton } from "./SpaceSkeletons";
import { SyncedHostContext } from "./synced/SyncedContext";
import { useSyncedHost } from "./synced/useSyncedHost";

type OpenSpaceSource = (
  target: SpacePageNavigationTarget,
  options?: { readonly focusTitle?: boolean },
) => void;

const SpaceStructureControls = lazy(() => import("./SpaceStructureControls"));

export function SpaceDocumentSurface({
  target,
  current,
  onOpenSource,
  historyRef,
  agentChanges,
  notInGoogleDoc,
}: {
  target: SpacePageNavigationTarget;
  current: () => boolean;
  onOpenSource: OpenSpaceSource;
  historyRef?: Ref<SpaceSavedHistoryHandle | null>;
  agentChanges?: ReadonlySet<SpaceBlockId> | undefined;
  notInGoogleDoc?: ReadonlySet<SpaceBlockId> | undefined;
}) {
  const registry = useContext(RegistryContext);
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState<{
    registry: typeof registry;
    stamp: string;
    result: { controller: SpaceDocumentController } | { error: unknown };
  } | null>(null);
  const { environmentId, pageId } = target;
  const stamp = JSON.stringify([environmentId, pageId, attempt]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Acquire and release the external document session shared by route and panel mounts.
  useEffect(() => {
    const key = { environmentId, pageId };
    const documents = spaceDocuments(registry);
    let active = true;
    const document = documents.open(key);
    void document.ready.then(
      (controller) => {
        if (active) setOpened({ registry, stamp, result: { controller } });
      },
      (error: unknown) => {
        if (active) setOpened({ registry, stamp, result: { error } });
      },
    );
    return () => {
      active = false;
      document.release();
    };
  }, [environmentId, pageId, registry, stamp]);
  if (!opened || opened.registry !== registry || opened.stamp !== stamp)
    return <SpaceDocumentSkeleton />;
  const result = opened.result;
  if ("error" in result)
    return (
      <div>
        <p role="alert" className="text-sm text-destructive-foreground">
          {message(result.error)}
        </p>
        <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
          <T>Retry opening document</T>
        </Button>
      </div>
    );
  if (
    result.controller.session.key.environmentId !== environmentId ||
    result.controller.session.key.pageId !== pageId
  )
    return <SpaceDocumentSkeleton />;
  return (
    <DocumentContent
      controller={result.controller}
      targetBlockId={target.blockId}
      current={current}
      onOpenSource={onOpenSource}
      historyRef={historyRef}
      agentChanges={agentChanges}
      notInGoogleDoc={notInGoogleDoc}
    />
  );
}

function message(error: unknown) {
  return error instanceof Error ? error.message : m(msg("Could not load or save this document."));
}

async function createChildAfter(
  controller: SpaceDocumentController,
  owner: ReturnType<typeof spaceRootReorder>,
  blockId: SpaceBlockId | null,
): Promise<SpacePageNavigationTarget | null> {
  const { environmentId, pageId } = controller.session.key;
  await controller.save();
  await owner.loadBody(pageId);
  const body = owner.getSnapshot().body;
  if (!body) return null;
  const createdId = await owner.createChild("", placementAfterBlock(pageId, body.blocks, blockId));
  return createdId ? { environmentId, spaceId: body.spaceId, pageId: createdId } : null;
}

function DocumentContent({
  controller,
  targetBlockId,
  current,
  onOpenSource,
  historyRef,
  agentChanges,
  notInGoogleDoc,
}: {
  controller: SpaceDocumentController;
  targetBlockId?: SpaceBlockId | undefined;
  current: () => boolean;
  onOpenSource: OpenSpaceSource;
  historyRef: Ref<SpaceSavedHistoryHandle | null> | undefined;
  agentChanges: ReadonlySet<SpaceBlockId> | undefined;
  notInGoogleDoc: ReadonlySet<SpaceBlockId> | undefined;
}) {
  const gt = useGT();

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [sourceAttempt, setSourceAttempt] = useState(0);
  const sources = useSpaceReferenceController(controller.session.key.environmentId, sourceAttempt);
  const mentions = sources
    ? new SpaceMentionController(sources, controller.session.key.environmentId)
    : null;
  const registry = useContext(RegistryContext);
  const comments = useSpaceComments(
    controller.session.key.environmentId,
    controller.session.key.pageId,
  );
  const environment = useEnvironment(controller.session.key.environmentId);
  const capability = environment?.serverConfig?.environment.capabilities.spaces;
  const mediaSupported =
    capability?.version === 2 && capability.features?.assets === true && !!capability.limits.assets;
  const blockPermission = useAtomValue(
    spacesEnvironment.moveBlocks.permissionAtom(controller.session.key.environmentId),
  );
  const createPermission = useAtomValue(
    spacesEnvironment.createChild.permissionAtom(controller.session.key.environmentId),
  );
  const databaseCreatePermission = useAtomValue(
    databasePorts.permission.create(controller.session.key.environmentId),
  );
  const bookmarkPreview = useBookmarkPreview(
    registry,
    controller.session.key.environmentId,
    capability?.features?.bookmarks === true,
  );
  const [linking, setLinking] = useState<{
    readonly place: (content: SpaceDatabaseBlock["content"]) => boolean;
  } | null>(null);
  const [blockMove, setBlockMove] = useState<SpaceBlockMoveProof | null>(null);
  const [moveError, setMoveError] = useState<unknown>(null);
  const [bridge] = useState(
    () =>
      new SpaceEditorBridge(
        controller,
        () => SpaceBlockId.make(randomUUID()),
        (description) =>
          toastManager.add({ type: "error", title: gt`Couldn't apply that change`, description }),
      ),
  );
  // One stable object: this component re-renders per keystroke and database blocks must not.
  const [latest] = useState(() => new Latest({ current, onOpenSource }));
  const [databaseHost] = useState<DatabaseBlockHost>(() => ({
    environmentId: controller.session.key.environmentId,
    pageId: controller.session.key.pageId,
    controller,
    adapter: bridge.adapter,
    openPage: (target) => {
      const { current: isCurrent, onOpenSource: open } = latest.get();
      if (isCurrent()) open(target);
    },
  }));
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Point the stable database host at the latest route callbacks.
  useLayoutEffect(() => {
    latest.set({ current, onOpenSource });
  });
  const synced = useSyncedHost(controller, latest);
  const syncedEnabled = capability?.features?.syncedBlocks === true;
  const canReadSource = () => !!sources?.current() && current();
  const renderChild = (block: SpaceBlock, captionInEditor = false) => {
    if (!isKnownSpaceBlock(block)) return null;
    if (["image", "pdf", "video"].includes(block.type))
      return (
        <SpaceMediaBlock
          environmentId={controller.session.key.environmentId}
          block={block}
          showCaption={!captionInEditor}
          current={canReadSource}
        />
      );
    if (block.type !== "child_page") return null;
    return (
      <SpaceChildPageRow
        environmentId={controller.session.key.environmentId}
        pageId={block.content.pageId}
        current={() =>
          !!sources?.current() &&
          current() &&
          bridge.childPageTarget(block.id) === block.content.pageId
        }
        onOpen={onOpenSource}
      />
    );
  };
  const navigate = useNavigate();
  const openThread = (thread: ScopedThreadRef) => {
    if (current())
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
  };
  const createPage = async (blockId: SpaceBlockId | null) => {
    try {
      const created = await createChildAfter(
        controller,
        spaceRootReorder(registry, controller.session.key.environmentId),
        blockId,
      );
      if (created && current()) onOpenSource(created, { focusTitle: true });
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't create the page`,
        description: plain(failure, "Try again in a moment."),
      });
    }
  };
  const { session, loading, error } = snapshot;
  const databaseLayout =
    session.blocks.length === 1 && isSpaceDatabaseBlock(session.blocks[0]) ? "page" : "inline";
  const permission = useAtomValue(
    spacesEnvironment.apply.permissionAtom(controller.session.key.environmentId),
  );
  const run = (operation: Promise<unknown>) => {
    void operation.catch(() => {});
  };
  const compensable = (direction: "undo" | "redo") =>
    permission &&
    !controller.structureBlocked() &&
    !loading &&
    !error &&
    (mediaSupported || !bridge.compensationUsesMedia(direction)) &&
    controller.session.compensationAvailability(direction) === null;
  useImperativeHandle(historyRef, () => ({
    availability: () => ({ undo: compensable("undo"), redo: compensable("redo") }),
    run: (direction) => run(bridge.compensate(direction)),
  }));
  const autosave = useRef<ReturnType<typeof createAutosave> | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Debounced autosave subscribes to the external document session and flushes on leave.
  useEffect(() => {
    const failure = (error: unknown) => {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't save")),
        description: message(error),
        actionProps: { children: m(msg("Retry")), onClick: () => autosave.current?.retry() },
      });
    };
    const saver = createAutosave({
      save: () =>
        controller.save().catch((error: unknown) => {
          failure(error);
          throw error;
        }),
    });
    autosave.current = saver;
    const sync = () => {
      const state = controller.session.getSnapshot();
      const ready =
        state.hydrated &&
        state.dirty &&
        !state.pending &&
        state.status === "draft" &&
        !state.recoveryReason &&
        state.persistenceError === null &&
        !controller.structureBlocked() &&
        !controller.getSnapshot().loading;
      saver.update(ready ? state.generation : null);
    };
    const leave = () => {
      if (document.visibilityState === "hidden") saver.flush();
    };
    const unsubscribe = controller.subscribe(sync);
    document.addEventListener("visibilitychange", leave);
    window.addEventListener("pagehide", saver.flush);
    sync();
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", leave);
      window.removeEventListener("pagehide", saver.flush);
      saver.dispose();
      autosave.current = null;
    };
  }, [controller]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Synchronises the open document with the server's page change stream.
  useEffect(
    () =>
      registry.subscribe(
        spacesEnvironment.pageLive(
          controller.session.key.environmentId,
          controller.session.key.pageId,
        ),
        (signal) => void controller.liveRefresh(signal),
        { immediate: true },
      ),
    [controller, registry],
  );
  const needsAttention =
    session.hydrated &&
    (session.status === "conflict" ||
      session.status === "uncertain" ||
      !!session.persistenceError ||
      !!error ||
      (!!session.pending && session.status === "draft"));
  const canDiscard = session.dirty && !session.pending;
  const moreWindows =
    !session.hydrated ||
    !controller.editorWindow().completeParents.includes(null) ||
    !!snapshot.nextCursor;
  const showFooter = moreWindows || needsAttention || !!snapshot.imageAdmissionError;
  return (
    <div className="space-y-3" onBlur={() => autosave.current?.flush()}>
      {session.hydrated && !sources?.current() ? (
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSourceAttempt((value) => value + 1)}
          >
            <T>Reconnect</T>
          </Button>
        </div>
      ) : null}
      {!session.hydrated ? <SpaceDocumentSkeleton /> : null}
      {controller.structureBlocked() ? (
        <p role="status" className="sr-only">
          <T>This page is being updated. Editing resumes shortly.</T>
        </p>
      ) : null}
      {session.hydrated ? (
        <DatabaseBlockHostProvider
          host={databaseHost}
          layout={databaseLayout}
          editable={
            permission &&
            !controller.structureBlocked() &&
            !loading &&
            session.persistenceError === null &&
            session.status !== "conflict" &&
            session.status !== "uncertain"
          }
        >
          <SyncedHostContext.Provider value={syncedEnabled ? synced.host : null}>
            <SpaceEditor
              mentions={mentions}
              comments={comments.enabled ? comments.controller : undefined}
              onOpenSource={onOpenSource}
              onOpenThread={openThread}
              mediaEditable={mediaSupported}
              adapter={bridge.adapter}
              bridge={bridge}
              targetBlockId={targetBlockId}
              agentChanges={agentChanges}
              notInGoogleDoc={notInGoogleDoc}
              sourceOwner={sources}
              images={spaceImages(registry)}
              current={canReadSource}
              renderChild={renderChild}
              blockFeatures={{
                tabs: capability?.features?.tabs === true,
                synced: syncedEnabled,
                tableOfContents: capability?.features?.tableOfContents === true,
                tables: capability?.features?.tables === true,
                columns: capability?.features?.columns === true,
                bookmarks: capability?.features?.bookmarks === true,
              }}
              onBookmarkPreview={bookmarkPreview}
              onCreatePage={
                capability?.version === 2 && createPermission && !snapshot.metadata?.page.row
                  ? (blockId) => void createPage(blockId)
                  : undefined
              }
              onCreateDatabase={
                capability?.version === 2 &&
                capability.features?.databases === true &&
                capability.limits.databases &&
                databaseCreatePermission
                  ? (place, kind) =>
                      kind === "linked"
                        ? setLinking({ place })
                        : void createDatabaseBlock({ registry, controller, place })
                  : undefined
              }
              onMoveBlocks={
                capability?.version === 2 &&
                capability.features?.blockMoves === true &&
                blockPermission
                  ? async (state) => {
                      try {
                        setMoveError(null);
                        const selected = bridge.blockMoveSelection(state);
                        const proof = await spaceRootReorder(
                          registry,
                          controller.session.key.environmentId,
                        ).selectBlocks(
                          controller.session.key.pageId,
                          selected.revision,
                          selected.blockIds,
                        );
                        setBlockMove(proof);
                      } catch (error) {
                        setMoveError(error);
                      }
                    }
                  : undefined
              }
              editable={
                permission &&
                !controller.structureBlocked() &&
                !loading &&
                session.persistenceError === null &&
                session.status !== "conflict" &&
                session.status !== "uncertain"
              }
            />
          </SyncedHostContext.Provider>
        </DatabaseBlockHostProvider>
      ) : null}
      {syncedEnabled ? synced.dialog : null}
      {targetBlockId ? (
        <SpaceSourceOpen
          owner={sources}
          target={{ kind: "block", blockId: targetBlockId }}
          current={() => !!sources?.current() && current()}
          onOpen={onOpenSource}
          label={gt`current linked source`}
        />
      ) : null}
      {moveError ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {message(moveError)}
        </p>
      ) : null}
      {snapshot.metadata ? (
        <LinkedViewDialog
          open={linking !== null}
          environmentId={controller.session.key.environmentId}
          spaceId={snapshot.metadata.page.spaceId}
          onClose={() => setLinking(null)}
          onPick={(databaseId) => {
            if (linking?.place({ databaseId, viewIds: [] }) === false)
              toastManager.add({ type: "error", title: gt`Couldn't place the linked view` });
            setLinking(null);
          }}
        />
      ) : null}
      {blockMove && snapshot.metadata ? (
        <Suspense fallback={null}>
          <SpaceStructureControls
            target={{ ...controller.session.key, spaceId: snapshot.metadata.page.spaceId }}
            location={snapshot.metadata.page.location}
            current={() =>
              controller.getSnapshot().error === null && controller.session.getSnapshot().hydrated
            }
            blocks={blockMove}
            onClose={() => setBlockMove(null)}
          />
        </Suspense>
      ) : null}
      {showFooter ? (
        <div className="flex flex-wrap items-center gap-2 border-t pt-3 text-sm">
          {needsAttention || snapshot.imageAdmissionError ? (
            <>
              <span role="alert" className="text-destructive-foreground">
                <T>Couldn't save</T>
                {session.status === "conflict"
                  ? gt` · This page changed somewhere else. Your edits are kept on this device.`
                  : error
                    ? ` · ${message(error)}`
                    : snapshot.imageAdmissionError
                      ? ` · ${message(snapshot.imageAdmissionError)}`
                      : session.persistenceError
                        ? gt` · Couldn't keep a copy on this device.`
                        : ""}
              </span>
              {session.status !== "conflict" ? (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={
                    session.status === "saving" ||
                    controller.structureBlocked() ||
                    !session.hydrated ||
                    !!session.recoveryReason
                  }
                  onClick={() =>
                    session.persistenceError
                      ? run(controller.session.persistDraft())
                      : autosave.current?.retry()
                  }
                >
                  <T>Retry</T>
                </Button>
              ) : null}
              {canDiscard ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={controller.structureBlocked() || loading || session.status === "saving"}
                  onClick={() => setConfirmDiscard(true)}
                >
                  <T>Discard changes</T>
                </Button>
              ) : null}
            </>
          ) : null}
          {moreWindows ? (
            <Button
              variant="ghost"
              size="xs"
              disabled={
                loading ||
                (session.hydrated && (session.dirty || !!session.pending || !snapshot.nextCursor))
              }
              onClick={() =>
                run(
                  !session.hydrated
                    ? controller.open()
                    : snapshot.nextCursor
                      ? controller.next()
                      : controller.refresh(),
                )
              }
            >
              {session.hydrated ? gt`Load more` : gt`Retry`}
            </Button>
          ) : null}
        </div>
      ) : null}
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Discard unsaved changes?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Your edits on this device will be lost and the page will show its last saved
                version.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Keep editing</T>
            </AlertDialogClose>
            <AlertDialogClose
              render={<Button variant="destructive" />}
              onClick={() => run(controller.discard())}
            >
              <T>Discard changes</T>
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
