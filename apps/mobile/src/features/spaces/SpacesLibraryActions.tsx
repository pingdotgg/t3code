import { m } from "../../i18n/messages";
import { msg, useGT, T, Var } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { canBrowseSpaces } from "@t2code/client-runtime/state/spaces";
import {
  isSpaceListItem,
  normalizeSpacePageIcon,
  type SpaceRootReorder,
  type SpaceBlockMoveProof,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts";
import type {
  SpaceBlockId,
  SpaceId,
  SpacePageDestination,
  SpacePageId,
  SpacePageSummary,
  SpaceSummary,
  SpaceReadBlocksResult,
} from "@t2code/contracts/spaces";
import { useState, useSyncExternalStore } from "react";
import { LegendList } from "@legendapp/list/react-native";
import { Modal, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../state/query";
import {
  getMobileSpaceStructure,
  spacesEnvironment,
  useSpacesReadAccess,
} from "../../state/spaces";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { SpacesPageShareControls } from "./SpacesPageShareControls";
import { SpacesDraftWithAgentButton } from "./SpacesDraftWithAgentSheet";
import { SpacesTemplateButton } from "./SpacesTemplatePicker";
import { SpacesRecoveryControls } from "./SpacesRecoveryControls";
import { selectMobileSpacesBlockMove } from "./structure";

type Intent =
  | { kind: "createSpace" }
  | { kind: "createPage" | "renameSpace"; space: SpaceSummary }
  | { kind: "renamePage" | "iconPage" | "child" | "move" | "blocks"; page: SpacePageSummary };
interface Props {
  readonly environmentId: EnvironmentId;
  readonly spaceId?: SpaceId;
  readonly page?: SpacePageSummary;
  readonly window?: SpaceReadBlocksResult;
  readonly current?: () => boolean;
  readonly blocked?: boolean;
  readonly statusOnly?: boolean;
}
function ownerResult(environmentId: EnvironmentId) {
  try {
    return { owner: getMobileSpaceStructure(environmentId), error: null };
  } catch (cause) {
    return {
      owner: null,
      error: cause instanceof Error ? cause.message : m(msg("Structural recovery unavailable")),
    };
  }
}
export function SpacesLibraryActions(props: Props) {
  const [result] = useState(() => ownerResult(props.environmentId));
  return result.owner ? (
    <Actions {...props} owner={result.owner} />
  ) : (
    <Text accessibilityRole="alert" className="p-4 text-destructive">
      {result.error}
    </Text>
  );
}
function Actions({
  environmentId,
  spaceId,
  page,
  window: sourceWindow,
  current,
  blocked = false,
  statusOnly = false,
  owner,
}: Props & { owner: SpaceRootReorder }) {
  const gt = useGT();

  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const access = useSpacesReadAccess(environmentId);
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [destinationSpace, setDestinationSpace] = useState<SpaceId | null>(null);
  const [destinationPage, setDestinationPage] = useState<SpacePageId | null>(null);
  const [container, setContainer] = useState<SpaceBlockId | null>(null);
  const [movePhase, setMovePhase] = useState<"selection" | "source" | "destination">("source");
  const [selectedBlocks, setSelectedBlocks] = useState<readonly SpaceBlockId[]>([]);
  const [blockProof, setBlockProof] = useState<SpaceBlockMoveProof | null>(null);
  const createSpace = useAtomValue(spacesEnvironment.createSpace.permissionAtom(environmentId));
  const renameSpace = useAtomValue(spacesEnvironment.renameSpace.permissionAtom(environmentId));
  const createPage = useAtomValue(spacesEnvironment.createPage.permissionAtom(environmentId));
  const renamePage = useAtomValue(spacesEnvironment.updatePage.permissionAtom(environmentId));
  const createChild = useAtomValue(spacesEnvironment.createChild.permissionAtom(environmentId));
  const movePage = useAtomValue(spacesEnvironment.movePage.permissionAtom(environmentId));
  const moveBlocks = useAtomValue(spacesEnvironment.moveBlocks.permissionAtom(environmentId));
  const trashPage = useAtomValue(spacesEnvironment.trashPage.permissionAtom(environmentId));
  const restorePage = useAtomValue(spacesEnvironment.restorePage.permissionAtom(environmentId));
  const readable = canBrowseSpaces(access.availability) && access.current();
  const writable = readable && access.availability === "writable";
  const allowedContext = () => access.current() && (!current || current());
  const metadata = useEnvironmentQuery(
    readable && spaceId && !page && !statusOnly
      ? spacesEnvironment.pages({ environmentId, input: { environmentId, spaceId, limit: 1 } })
      : null,
  );
  const space = !metadata.isPending && access.current() ? metadata.data?.space : undefined;
  const pending = snapshot.journal.pending;
  const disabled =
    blocked || !writable || !snapshot.hydrated || snapshot.busy || !!pending || !allowedContext();
  const structural = access.capability?.version === 2;
  const run = (work: Promise<unknown>) => {
    setError(null);
    void work.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : gt`Could not update Spaces`),
    );
  };
  function choose(value: Intent, initial = "") {
    if (disabled) return;
    setTitle(initial);
    setIntent(value);
    setError(null);
    setMovePhase(value.kind === "blocks" ? "selection" : "source");
    setSelectedBlocks([]);
    setBlockProof(null);
    setDestinationSpace(null);
    setDestinationPage(null);
    setContainer(null);
  }
  const permitted =
    intent?.kind === "createSpace"
      ? createSpace
      : intent?.kind === "renameSpace"
        ? renameSpace
        : intent?.kind === "createPage"
          ? createPage
          : intent?.kind === "renamePage" || intent?.kind === "iconPage"
            ? renamePage
            : intent?.kind === "child"
              ? createChild
              : intent?.kind === "blocks"
                ? moveBlocks
                : movePage;
  function submit() {
    if (!intent || disabled || !permitted || !allowedContext()) return;
    let work: Promise<void>;
    switch (intent.kind) {
      case "createSpace":
        work = owner.createSpace(title);
        break;
      case "renameSpace":
        work = owner.renameSpace(intent.space, title);
        break;
      case "createPage":
        work = owner.createRootPage(intent.space, title);
        break;
      case "renamePage":
        work = owner.renamePage(intent.page, title);
        break;
      case "iconPage": {
        const icon = title.trim() === "" ? null : normalizeSpacePageIcon(title);
        if (icon === null && title.trim() !== "") {
          setError(gt`Enter a single emoji, or leave this empty to remove the icon.`);
          return;
        }
        work = owner.setPageIcon(intent.page, icon);
        break;
      }
      case "child":
        work = owner
          .createChild(title, {
            pageId: intent.page.id,
            parentId: null,
            beforeBlockId: null,
          })
          .then(() => {});
        break;
      case "move":
      case "blocks":
        return;
    }
    run(
      work.then(() => {
        if (!owner.getSnapshot().journal.pending) setIntent(null);
      }),
    );
  }
  const history = snapshot.journal.history;
  const inverseAllowed =
    history &&
    ("destination" in history
      ? history.operation === "moveBlocks"
        ? moveBlocks && access.capability?.features?.blockMoves === true
        : movePage
      : access.capability?.features?.recovery === true &&
        (history.operation === "trashPage" ? trashPage : restorePage));
  const result = snapshot.libraryResult;
  const resultPage = result?.page;
  const resultSpace = result?.space;
  const bodyReady =
    intent?.kind === "child" &&
    snapshot.body?.pageId === intent.page.id &&
    snapshot.body.nextCursor === null;
  const sourceReady = intent?.kind === "move" && snapshot.position?.pageId === intent.page.id;
  const movingBlocks = intent?.kind === "blocks";
  const moving = intent?.kind === "move" || movingBlocks;
  const sourceComplete =
    !!sourceWindow && sourceWindow.nextCursor === null && sourceWindow.revision === page?.revision;
  const destination = snapshot.window?.space.id === destinationSpace ? snapshot.window : null;
  const body =
    snapshot.body?.pageId === destinationPage && snapshot.body.spaceId === destinationSpace
      ? snapshot.body
      : null;
  const containerAvailable =
    container === null ||
    !!body?.blocks.some((block) => block.id === container && isSpaceListItem(block));
  const message =
    error ??
    (snapshot.error instanceof Error
      ? snapshot.error.message
      : snapshot.error
        ? "Structural recovery failed; existing data is retained"
        : null);
  function confirmMove(placement: SpacePageDestination, label: string) {
    if (
      !moving ||
      !intent ||
      disabled ||
      !(movingBlocks ? moveBlocks : movePage) ||
      !allowedContext()
    )
      return;
    if (
      movingBlocks &&
      (placement.kind !== "child" || !blockProof || snapshot.blockSelection !== blockProof)
    ) {
      setError(gt`The block selection changed. Close this form and select current roots again.`);
      return;
    }
    const sourceId = intent.page.id;
    Dialog.confirm({
      title: movingBlocks ? gt`Move these block subtrees?` : gt`Move page to this placement?`,
      message: gt`${{ label: String(label) }}. IDs and original content are preserved. Undo restores logical placement, not historical ranks or retired markers.`,
      confirmText: movingBlocks ? gt`Move blocks` : gt`Move page`,
      onConfirm: () => {
        if (allowedContext())
          run(
            (movingBlocks && placement.kind === "child" && blockProof
              ? owner.moveSelectedBlocks(blockProof, placement.placement)
              : owner.moveTo(sourceId, placement)
            ).then(() => {
              if (!owner.getSnapshot().journal.pending) setIntent(null);
            }),
          );
      },
    });
  }
  return (
    <View className="gap-2 p-4">
      {!snapshot.hydrated ? (
        <Text className="text-foreground-muted">
          <T>Loading structural recovery…</T>
        </Text>
      ) : null}
      {message ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {message}
        </Text>
      ) : null}
      {snapshot.notice ? (
        <Text className="text-sm text-foreground-muted">{snapshot.notice}</Text>
      ) : null}
      {pending ? (
        <View className="gap-2">
          <Text className="text-foreground">
            {pending.conflict
              ? gt`A known conflict is retained. Inspect explicitly before another operation.`
              : gt`An exact operation is retained. Recover its receipt before making another library change.`}
          </Text>
          <ControlPill
            variant="pill"
            label={pending.conflict ? gt`Inspect new intent` : gt`Recover exact operation`}
            disabled={snapshot.busy || !readable || (pending.conflict && !writable)}
            onPress={() =>
              pending.conflict
                ? Dialog.confirm({
                    title: gt`Inspect a new intent?`,
                    message: gt`The previous operation has a definite conflict. Clear that attempted intent and choose current details again.`,
                    confirmText: gt`Inspect again`,
                    onConfirm: () => run(owner.reinspect()),
                  })
                : run(owner.recover())
            }
          />
        </View>
      ) : null}
      {!snapshot.hydrated && message ? (
        <ControlPill
          variant="pill"
          label={gt`Retry journal load`}
          disabled={!readable || snapshot.busy}
          onPress={() => run(owner.hydrate())}
        />
      ) : null}
      <SpacesRecoveryControls
        environmentId={environmentId}
        owner={owner}
        page={page}
        current={current}
        blocked={blocked}
      />
      {!statusOnly ? (
        <>
          <View className="flex-row flex-wrap gap-2">
            {page ? (
              <>
                <ControlPill
                  variant="pill"
                  label={gt`Rename page`}
                  disabled={disabled || !renamePage || !!page.trash}
                  onPress={() => choose({ kind: "renamePage", page }, page.title)}
                />
                <ControlPill
                  variant="pill"
                  label={page.icon ? gt`Change icon` : gt`Add icon`}
                  disabled={disabled || !renamePage || !!page.trash}
                  onPress={() => choose({ kind: "iconPage", page }, page.icon ?? "")}
                />
                <ControlPill
                  variant="pill"
                  label={gt`Create child page`}
                  disabled={disabled || !structural || !createChild || !!page.trash}
                  onPress={() => choose({ kind: "child", page })}
                />
                <ControlPill
                  variant="pill"
                  label={gt`Move page`}
                  disabled={disabled || !structural || !movePage || !!page.trash}
                  onPress={() => choose({ kind: "move", page })}
                />
                <ControlPill
                  variant="pill"
                  label={gt`Move blocks / subtrees`}
                  disabled={
                    disabled ||
                    !structural ||
                    !moveBlocks ||
                    access.capability?.features?.blockMoves !== true ||
                    !sourceComplete ||
                    !!page.trash
                  }
                  onPress={() => choose({ kind: "blocks", page })}
                />
                {!page.trash ? (
                  <SpacesPageShareControls
                    environmentId={environmentId}
                    pageId={page.id}
                    disabled={blocked || !allowedContext()}
                  />
                ) : null}
                {!sourceComplete ? (
                  <Text className="text-foreground-muted">
                    <T>Block moves require the current complete loaded window.</T>
                  </Text>
                ) : null}
              </>
            ) : (
              <>
                <ControlPill
                  variant="pill"
                  label={gt`Create space`}
                  disabled={disabled || !createSpace}
                  onPress={() => choose({ kind: "createSpace" })}
                />
                <ControlPill
                  variant="pill"
                  label={gt`Create root page`}
                  disabled={disabled || !createPage || !space}
                  onPress={() => {
                    if (space) choose({ kind: "createPage", space });
                  }}
                />
                {space ? (
                  <SpacesTemplateButton
                    environmentId={environmentId}
                    space={space}
                    owner={owner}
                    disabled={disabled || !createPage}
                  />
                ) : null}
                {space ? (
                  <SpacesDraftWithAgentButton
                    environmentId={environmentId}
                    space={space}
                    owner={owner}
                    disabled={disabled || !createPage}
                  />
                ) : null}
                <ControlPill
                  variant="pill"
                  label={gt`Rename space`}
                  disabled={disabled || !renameSpace || !space}
                  onPress={() => {
                    if (space) choose({ kind: "renameSpace", space }, space.title);
                  }}
                />
                {metadata.error ? (
                  <ControlPill
                    variant="pill"
                    label={gt`Refresh space details`}
                    disabled={!readable}
                    onPress={() => metadata.refresh()}
                  />
                ) : null}
              </>
            )}
          </View>
          {space?.isDefault ? (
            <Text className="text-sm text-foreground-muted">
              <T>Default space. Spaces cannot be deleted here.</T>
            </Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <ControlPill
              variant="pill"
              label={gt`Undo last action`}
              disabled={disabled || !structural || !inverseAllowed || history?.direction !== "undo"}
              onPress={() => run(owner.compensate("undo"))}
            />
            <ControlPill
              variant="pill"
              label={gt`Redo last action`}
              disabled={disabled || !structural || !inverseAllowed || history?.direction !== "redo"}
              onPress={() => run(owner.compensate("redo"))}
            />
          </View>
          {!history ? (
            <Text className="text-sm text-foreground-muted">
              <T>Undo is unavailable for metadata changes or an unproven inverse.</T>
            </Text>
          ) : null}
          {resultPage && readable ? (
            <ControlPill
              variant="pill"
              label={gt`Open ${{ value1: String(resultPage.title || "page") }}`}
              onPress={() =>
                navigation.push("SpacesPage", {
                  environmentId,
                  spaceId: resultPage.spaceId,
                  pageId: resultPage.id,
                })
              }
            />
          ) : null}
          {resultSpace && !resultPage && readable ? (
            <ControlPill
              variant="pill"
              label={gt`Open ${{ value1: String(resultSpace.title || "space") }}`}
              onPress={() =>
                navigation.push("SpacesLibrary", { environmentId, spaceId: resultSpace.id })
              }
            />
          ) : null}
        </>
      ) : null}
      <Modal
        visible={intent !== null && readable}
        transparent
        animationType="none"
        onRequestClose={() => {
          if (!snapshot.busy) setIntent(null);
        }}
      >
        <View className="flex-1 justify-center bg-black/40">
          <View className="m-4 max-h-[85%] gap-3 rounded-xl bg-background p-4">
            <Text accessibilityRole="header" className="text-lg font-bold text-foreground">
              {movingBlocks
                ? gt`Move block subtrees`
                : intent?.kind === "move"
                  ? gt`Move page`
                  : gt`Space library change`}
            </Text>
            {message ? (
              <Text accessibilityRole="alert" className="text-destructive">
                {message}
              </Text>
            ) : null}
            {pending ? (
              <Text className="text-foreground-muted">
                <T>Close this form and recover the exact retained operation.</T>
              </Text>
            ) : moving && intent ? (
              <>
                {movePhase === "selection" && movingBlocks ? (
                  <>
                    <Text className="text-foreground">
                      <T>
                        Select contiguous subtree roots in one container. Descendants move with
                        their root. Original opaque content is preserved.
                      </T>
                    </Text>
                    <LegendList
                      renderScrollComponent={NativeScrollView}
                      data={sourceWindow?.blocks ?? []}
                      keyExtractor={(block) => block.id}
                      extraData={{ selectedBlocks, disabled, sourceComplete }}
                      style={{ maxHeight: 240 }}
                      renderItem={({ item: block }) => (
                        <ControlPill
                          variant="pill"
                          label={`${selectedBlocks.includes(block.id) ? "Selected: " : ""}${block.type} (${block.id})`}
                          disabled={disabled || !sourceComplete}
                          onPress={() =>
                            setSelectedBlocks((old) => {
                              const ids = old.includes(block.id)
                                ? old.filter((id) => id !== block.id)
                                : [...old, block.id];
                              return (sourceWindow?.blocks ?? [])
                                .filter((item) => ids.includes(item.id))
                                .map((item) => item.id);
                            })
                          }
                        />
                      )}
                    />
                    <ControlPill
                      variant="pill"
                      label={gt`Prove selection and choose destination`}
                      disabled={
                        disabled || !moveBlocks || !sourceComplete || selectedBlocks.length === 0
                      }
                      onPress={() => {
                        if (!sourceWindow || !page || !allowedContext()) return;
                        run(
                          (async () => {
                            const proof = await selectMobileSpacesBlockMove(
                              owner,
                              page,
                              sourceWindow,
                              selectedBlocks,
                            );
                            if (!allowedContext())
                              throw new Error("The source changed; select again");
                            setBlockProof(proof);
                            setMovePhase("destination");
                            await owner.browseSpaces();
                          })(),
                        );
                      }}
                    />
                  </>
                ) : movePhase === "source" ? (
                  <>
                    <Text className="text-foreground">
                      <T>
                        Prove the page’s current position and successor before choosing a
                        destination.
                      </T>
                    </Text>
                    <ControlPill
                      variant="pill"
                      label={gt`Load source ownership`}
                      disabled={disabled}
                      onPress={() => run(owner.loadSource(intent.page.id))}
                    />
                    <ControlPill
                      variant="pill"
                      label={gt`First source roots`}
                      disabled={disabled}
                      onPress={() => run(owner.browse(intent.page.spaceId, intent.page.id))}
                    />
                    <ControlPill
                      variant="pill"
                      label={gt`Next source roots`}
                      disabled={
                        disabled ||
                        snapshot.window?.space.id !== intent.page.spaceId ||
                        snapshot.parentPageId !== null ||
                        !snapshot.window.nextCursor
                      }
                      onPress={() => run(owner.browse(intent.page.spaceId, intent.page.id, true))}
                    />
                    <Text className="text-sm text-foreground-muted">
                      {sourceReady
                        ? gt`Source position is proven.`
                        : gt`Root pages need their visible successor or the final root window. Nested sources need a complete bounded parent body.`}
                    </Text>
                    <ControlPill
                      variant="pill"
                      label={gt`Choose destination space`}
                      disabled={disabled || !sourceReady}
                      onPress={() => {
                        setMovePhase("destination");
                        run(owner.browseSpaces());
                      }}
                    />
                  </>
                ) : (
                  <>
                    {!destinationPage ? (
                      <>
                        <View className="flex-row gap-2">
                          <ControlPill
                            variant="pill"
                            label={gt`First spaces`}
                            disabled={disabled}
                            onPress={() => run(owner.browseSpaces())}
                          />
                          <ControlPill
                            variant="pill"
                            label={gt`Next spaces`}
                            disabled={disabled || !snapshot.spaces?.nextCursor}
                            onPress={() => run(owner.browseSpaces(true))}
                          />
                        </View>
                        <LegendList
                          renderScrollComponent={NativeScrollView}
                          data={snapshot.spaces?.items ?? []}
                          keyExtractor={(item) => item.id}
                          extraData={disabled}
                          style={{ maxHeight: 120 }}
                          renderItem={({ item }) => (
                            <ControlPill
                              variant="pill"
                              label={item.title || gt`Untitled space`}
                              disabled={disabled}
                              onPress={() => {
                                setDestinationSpace(item.id);
                                setDestinationPage(null);
                                setContainer(null);
                                run(owner.browse(item.id, intent.page.id));
                              }}
                            />
                          )}
                        />
                      </>
                    ) : null}
                    {destination ? (
                      <>
                        {!destinationPage ? (
                          <>
                            <View className="flex-row gap-2">
                              <ControlPill
                                variant="pill"
                                label={gt`First destination pages`}
                                disabled={disabled}
                                onPress={() =>
                                  run(
                                    owner.browse(
                                      destination.space.id,
                                      intent.page.id,
                                      false,
                                      snapshot.parentPageId,
                                    ),
                                  )
                                }
                              />
                              <ControlPill
                                variant="pill"
                                label={gt`Next destination pages`}
                                disabled={disabled || !destination.nextCursor}
                                onPress={() =>
                                  run(
                                    owner.browse(
                                      destination.space.id,
                                      intent.page.id,
                                      true,
                                      snapshot.parentPageId,
                                    ),
                                  )
                                }
                              />
                              <ControlPill
                                variant="pill"
                                label={gt`Destination roots`}
                                disabled={disabled}
                                onPress={() =>
                                  run(owner.browse(destination.space.id, intent.page.id))
                                }
                              />
                            </View>
                            <LegendList
                              renderScrollComponent={NativeScrollView}
                              data={destination.items.filter(
                                (item) => movingBlocks || item.id !== intent.page.id,
                              )}
                              keyExtractor={(item) => item.id}
                              style={{ maxHeight: 160 }}
                              extraData={{ movingBlocks, disabled }}
                              ListEmptyComponent={
                                <Text className="text-foreground-muted">
                                  {destination.nextCursor
                                    ? gt`No pages in this window; continue explicitly.`
                                    : gt`No other pages in this window.`}
                                </Text>
                              }
                              renderItem={({ item }) => (
                                <View className="gap-1 py-2">
                                  <Text className="text-foreground">
                                    {item.title || gt`Untitled page`}
                                  </Text>
                                  {!movingBlocks && snapshot.parentPageId === null ? (
                                    <ControlPill
                                      variant="pill"
                                      label={gt`Before ${{ value1: String(item.title || "untitled page") }}`}
                                      disabled={disabled}
                                      onPress={() =>
                                        confirmMove(
                                          {
                                            kind: "root",
                                            spaceId: destination.space.id,
                                            beforePageId: item.id,
                                          },
                                          `Before ${item.title || "untitled page"} in ${destination.space.title}`,
                                        )
                                      }
                                    />
                                  ) : null}
                                  <ControlPill
                                    variant="pill"
                                    label={gt`Browse child pages`}
                                    disabled={disabled}
                                    onPress={() =>
                                      run(
                                        owner.browse(
                                          destination.space.id,
                                          intent.page.id,
                                          false,
                                          item.id,
                                        ),
                                      )
                                    }
                                  />
                                  <ControlPill
                                    variant="pill"
                                    label={gt`Choose placement inside`}
                                    disabled={disabled}
                                    onPress={() => {
                                      setDestinationPage(item.id);
                                      setContainer(null);
                                      run(owner.loadBody(item.id));
                                    }}
                                  />
                                </View>
                              )}
                            />
                            {!movingBlocks && snapshot.parentPageId === null ? (
                              <ControlPill
                                variant="pill"
                                label={gt`At end of this space`}
                                disabled={disabled || destination.nextCursor !== null}
                                onPress={() =>
                                  confirmMove(
                                    {
                                      kind: "root",
                                      spaceId: destination.space.id,
                                      beforePageId: null,
                                    },
                                    `At the end of ${destination.space.title}`,
                                  )
                                }
                              />
                            ) : null}
                          </>
                        ) : (
                          <ControlPill
                            variant="pill"
                            label={gt`Back to destination pages`}
                            disabled={disabled}
                            onPress={() => setDestinationPage(null)}
                          />
                        )}
                        {destinationPage && !body ? (
                          <ControlPill
                            variant="pill"
                            label={gt`Retry destination body`}
                            disabled={disabled}
                            onPress={() => run(owner.loadBody(destinationPage))}
                          />
                        ) : null}
                        {body ? (
                          <View className="gap-2">
                            <Text className="text-foreground">
                              <T>
                                Destination page <Var>{body.pageId}</Var>
                              </T>
                            </Text>
                            {body.nextCursor !== null ? (
                              <Text className="text-destructive">
                                <T>
                                  This destination body is partial. Child placement is unavailable.
                                </T>
                              </Text>
                            ) : (
                              <>
                                <ControlPill
                                  variant="pill"
                                  label={gt`Page body root`}
                                  disabled={disabled}
                                  onPress={() => setContainer(null)}
                                />
                                <LegendList
                                  renderScrollComponent={NativeScrollView}
                                  data={body.blocks.filter(isSpaceListItem)}
                                  keyExtractor={(block) => block.id}
                                  extraData={{ container, disabled }}
                                  style={{ maxHeight: 100 }}
                                  renderItem={({ item: block }) => (
                                    <ControlPill
                                      variant="pill"
                                      label={gt`List ${{ id: String(block.id) }}${{ value2: String(container === block.id ? " (selected)" : "") }}`}
                                      disabled={disabled}
                                      onPress={() => setContainer(block.id)}
                                    />
                                  )}
                                />
                                {!containerAvailable ? (
                                  <Text className="text-destructive">
                                    <T>
                                      The selected list container is unavailable. Choose a current
                                      placement again.
                                    </T>
                                  </Text>
                                ) : null}
                                <LegendList
                                  renderScrollComponent={NativeScrollView}
                                  data={body.blocks.filter((block) => block.parentId === container)}
                                  keyExtractor={(block) => block.id}
                                  extraData={{ container, containerAvailable, disabled }}
                                  style={{ maxHeight: 120 }}
                                  renderItem={({ item: block }) => (
                                    <ControlPill
                                      variant="pill"
                                      label={gt`Before ${{ type: String(block.type) }} (${{ id: String(block.id) }})`}
                                      disabled={disabled || !containerAvailable}
                                      onPress={() =>
                                        confirmMove(
                                          {
                                            kind: "child",
                                            placement: {
                                              pageId: body.pageId,
                                              parentId: container,
                                              beforeBlockId: block.id,
                                            },
                                          },
                                          `Inside ${body.pageId}, before ${block.id}`,
                                        )
                                      }
                                    />
                                  )}
                                />
                                <ControlPill
                                  variant="pill"
                                  label={container ? gt`At list end` : gt`At page body end`}
                                  disabled={disabled || !containerAvailable}
                                  onPress={() =>
                                    confirmMove(
                                      {
                                        kind: "child",
                                        placement: {
                                          pageId: body.pageId,
                                          parentId: container,
                                          beforeBlockId: null,
                                        },
                                      },
                                      `At the end of ${container ?? body.pageId}`,
                                    )
                                  }
                                />
                              </>
                            )}
                          </View>
                        ) : null}
                      </>
                    ) : (
                      <Text className="text-foreground-muted">
                        <T>Choose a space from this bounded window.</T>
                      </Text>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                <TextInput
                  accessibilityLabel={intent?.kind === "iconPage" ? gt`Page icon` : gt`Title`}
                  value={title}
                  onChangeText={setTitle}
                  editable={writable && !snapshot.busy && !pending}
                  maxLength={
                    intent?.kind === "iconPage"
                      ? 32
                      : Math.min(1024, access.capability?.limits.maxTitleBytes ?? 256)
                  }
                  placeholder={intent?.kind === "iconPage" ? gt`Emoji (empty removes)` : gt`Title`}
                  className="rounded-lg border border-border p-3 text-foreground"
                />
                {intent?.kind === "child" ? (
                  <>
                    <Text className="text-foreground-muted">
                      <T>
                        Append a child page only after the complete parent body is loaded. Partial
                        bodies are unavailable here.
                      </T>
                    </Text>
                    <ControlPill
                      variant="pill"
                      label={gt`Load complete parent`}
                      disabled={disabled}
                      onPress={() => run(owner.loadBody(intent.page.id))}
                    />
                    {snapshot.body?.pageId === intent.page.id &&
                    snapshot.body.nextCursor !== null ? (
                      <Text className="text-destructive">
                        <T>This parent is partial. No child will be created.</T>
                      </Text>
                    ) : null}
                  </>
                ) : null}
                <ControlPill
                  variant="pill"
                  label={
                    intent?.kind === "iconPage"
                      ? gt`Save icon`
                      : intent?.kind === "renamePage" || intent?.kind === "renameSpace"
                        ? gt`Confirm rename`
                        : gt`Create`
                  }
                  disabled={disabled || !permitted || (intent?.kind === "child" && !bodyReady)}
                  onPress={submit}
                />
              </>
            )}
            <ControlPill
              variant="pill"
              label={pending ? gt`Close` : gt`Cancel`}
              disabled={snapshot.busy}
              onPress={() => setIntent(null)}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}
