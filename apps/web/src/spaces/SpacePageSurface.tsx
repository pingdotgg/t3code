import { useGT, T } from "gt-react";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  Fragment,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronRightIcon } from "lucide-react";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import {
  validateSpacePageSearch,
  type SpacePageNavigationTarget,
} from "@t2code/client-runtime/spaces";
import { canBrowseSpaces } from "@t2code/client-runtime/state/spaces";
import type { SpacePageId } from "@t2code/contracts/spaces";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironment } from "../state/environments";
import { spacesEnvironment, useSpacesAvailability } from "../state/spaces";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { RowPeekContext } from "./databases/row/rowPeekContext";
import { SpacePinButton } from "./SpacePinButton";
import { SpacePageShareStatus } from "./SpacePageShareStatus";
import { SpaceDriveSyncStatus } from "./SpaceDriveSyncStatus";
import { useSpaceDriveLink } from "./spaceDriveImport";
import { SpaceCommentsButton } from "./comments/SpaceCommentsButton";
import { SpacesUnavailable } from "./SpacesUnavailable";
import { SpaceDocumentSurface } from "./SpaceDocumentSurface";
import { SpaceTitleSkeleton } from "./SpaceSkeletons";
import { SpacePageMenu } from "./SpacePageMenu";
import { SpacePageAgentChanges, SpacePageEditedBy } from "./SpacePageEditedBy";
import { SpacePageSessions } from "./SpacePageSessions";
import { SpaceAgentReviewButton } from "./review/SpaceAgentReviewButton";
import { SpacePageBacklinks } from "./SpacePageBacklinks";
import { useSpacePageActivity } from "./agent/agentActivity";
import { usePageFullWidth } from "./pageWidth";
import type { SpaceSavedHistoryHandle } from "./savedHistory";
import type { SpaceRecoveryHandle } from "./SpaceRecoveryControls";
import type { SpaceStructureHandle } from "./SpaceStructureControls";

const PageTitleField = lazy(() =>
  import("./SpaceLibraryControls").then((module) => ({ default: module.PageTitleField })),
);
const PageIconField = lazy(() =>
  import("./SpaceLibraryControls").then((module) => ({ default: module.PageIconField })),
);
const SpaceRecoveryControls = lazy(() => import("./SpaceRecoveryControls"));
const SpaceStructureControls = lazy(() => import("./SpaceStructureControls"));
const RowProperties = lazy(() => import("./databases/row/RowProperties"));
const RowPeek = lazy(() => import("./databases/row/RowPeek"));

/** Set on the page a row opens in beside its table: the route stays on the database's page. */
export interface SpacePagePeek {
  readonly close: () => void;
  readonly isOpen: (pageId: SpacePageId) => boolean;
}

interface SpacePageSurfaceProps {
  target: SpacePageNavigationTarget;
  fullPage?: boolean;
  threadRef?: ScopedThreadRef;
  peek?: SpacePagePeek;
}

export default function SpacePageSurface(props: SpacePageSurfaceProps) {
  const ownerKey = JSON.stringify([props.target.environmentId, props.target.pageId]);
  const [peekState, setPeekState] = useState<{ key: string; pageId: SpacePageId } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  // Route mode only: beside the chat or inside a peek a row opens in place.
  const canPeek = !!props.fullPage && !props.threadRef && !props.peek;
  const peeked = canPeek && peekState?.key === ownerKey ? peekState.pageId : null;
  const openPeek = (pageId: SpacePageId) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPeekState({ key: ownerKey, pageId });
  };
  const surface = <SpacePageSurfaceBody {...props} />;
  if (!canPeek) return surface;
  return (
    <RowPeekContext.Provider value={openPeek}>
      <div className="relative flex h-full min-h-0 min-w-0 flex-1">
        {surface}
        {peeked === null ? null : (
          <Suspense fallback={null}>
            <RowPeek
              target={{
                environmentId: props.target.environmentId,
                spaceId: props.target.spaceId,
                pageId: peeked,
              }}
              onClose={() => {
                setPeekState(null);
                const element = opener.current;
                if (element?.isConnected) element.focus({ preventScroll: true });
              }}
            />
          </Suspense>
        )}
      </div>
    </RowPeekContext.Provider>
  );
}

function SpacePageSurfaceBody(props: SpacePageSurfaceProps) {
  const gt = useGT();

  const availability = useSpacesAvailability(props.target.environmentId);
  const router = useRouter();
  const history = useRef<SpaceSavedHistoryHandle>(null);
  const activity = useSpacePageActivity(props.target, null);
  const driveLink = useSpaceDriveLink(props.target.environmentId, props.target.pageId);
  const current = () => {
    if (!canBrowseSpaces(availability)) return false;
    if (props.peek) return props.peek.isOpen(props.target.pageId);
    if (props.threadRef) {
      const panel = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        props.threadRef,
      ).surfaces.find(
        (surface) =>
          surface.kind === "space-page" &&
          surface.target.environmentId === props.target.environmentId &&
          surface.target.pageId === props.target.pageId,
      );
      return panel?.kind === "space-page" && panel.target === props.target;
    }
    const params = router.state.matches.at(-1)?.params ?? {};
    return (
      !!props.fullPage &&
      "environmentId" in params &&
      params.environmentId === props.target.environmentId &&
      "pageId" in params &&
      params.pageId === props.target.pageId &&
      "spaceId" in params &&
      params.spaceId === props.target.spaceId &&
      validateSpacePageSearch(router.state.location.search).block === props.target.blockId
    );
  };
  const openSource = (
    target: SpacePageNavigationTarget,
    options?: { readonly focusTitle?: boolean },
  ) => {
    if (!current() || target.environmentId !== props.target.environmentId) return;
    if (props.threadRef) useRightPanelStore.getState().openSpacePage(props.threadRef, target);
    else
      void router.navigate({
        to: "/spaces/$environmentId/$spaceId/$pageId",
        params: target,
        search: target.blockId ? { block: target.blockId } : {},
        ...(options?.focusTitle ? { state: { focusTitle: target.pageId } } : {}),
      });
  };
  if (!canBrowseSpaces(availability)) return <SpacesUnavailable availability={availability} />;
  return (
    <section
      aria-label={props.peek ? gt`Row page` : gt`Space page`}
      data-space-comments-wide=""
      className="@container/space-page flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
    >
      <SpacePageMetadata {...props} history={history} activity={activity} onOpenPage={openSource}>
        <SpaceDocumentSurface
          key={JSON.stringify([props.target.environmentId, props.target.pageId])}
          target={props.target}
          current={current}
          onOpenSource={openSource}
          historyRef={history}
          agentChanges={activity.changed}
          notInGoogleDoc={driveLink ? new Set(driveLink.localOnlyBlockIds) : undefined}
        />
      </SpacePageMetadata>
    </section>
  );
}

function PageBar({
  fullPage,
  breadcrumb,
  children,
}: {
  fullPage: boolean;
  breadcrumb?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header
      className={cn(
        "z-10 flex h-12 shrink-0 items-center justify-between gap-2 border-b bg-background px-4 max-md:pl-24",
        fullPage && "sticky top-0",
      )}
    >
      <div className="min-w-0 flex-1">{breadcrumb}</div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </header>
  );
}

function PageColumn({
  fullPage,
  fullWidth,
  children,
}: {
  fullPage: boolean;
  fullWidth: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mx-auto w-full min-w-0 px-4 has-[[data-space-database-page]]:max-w-none",
        fullWidth ? "max-w-none" : "max-w-3xl",
        fullPage ? "py-10 sm:px-12" : "py-6 sm:px-12",
      )}
    >
      {children}
    </div>
  );
}

function SpacePageMetadata({
  target,
  fullPage = false,
  threadRef,
  peek,
  history,
  activity,
  onOpenPage,
  children,
}: SpacePageSurfaceProps & {
  history: RefObject<SpaceSavedHistoryHandle | null>;
  activity: ReturnType<typeof useSpacePageActivity>;
  onOpenPage: (target: SpacePageNavigationTarget) => void;
  children: ReactNode;
}) {
  const gt = useGT();

  const availability = useSpacesAvailability(target.environmentId);
  const environment = useEnvironment(target.environmentId);
  const version = environment?.serverConfig?.environment.capabilities.spaces?.version;
  const available = canBrowseSpaces(availability);
  const ownerKey = JSON.stringify([
    available,
    version,
    target.environmentId,
    target.pageId,
    target.spaceId,
    target.blockId,
    threadRef?.environmentId,
    threadRef?.threadId,
    fullPage,
    peek !== undefined,
  ]);
  const createQuery = () =>
    available && (version === 1 || version === 2)
      ? spacesEnvironment.location({
          environmentId: target.environmentId,
          input: { environmentId: target.environmentId, pageId: target.pageId, version },
        })
      : null;
  const [locationOwner, setLocationOwner] = useState(() => ({
    key: ownerKey,
    query: createQuery(),
  }));
  let owner = locationOwner;
  if (owner.key !== ownerKey) {
    owner = { key: ownerKey, query: createQuery() };
    setLocationOwner(owner);
  }
  const query = useEnvironmentQuery(owner.query);
  const [fullWidth] = usePageFullWidth(target.pageId);
  const router = useRouter();
  const locationState = useRouterState({ select: (state) => state.location.state });
  const structure = useRef<SpaceStructureHandle>(null);
  const recovery = useRef<SpaceRecoveryHandle>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- apply current location to the persisted panel hint and canonical route.
  useEffect(() => {
    const current = query.isSuccess && !query.isPending ? query.data?.current() : null;
    if (!current) return;
    if (threadRef) {
      const panel = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      ).surfaces.find(
        (surface) =>
          surface.kind === "space-page" &&
          surface.target.environmentId === target.environmentId &&
          surface.target.pageId === target.pageId,
      );
      if (panel?.kind === "space-page" && panel.target === target)
        useRightPanelStore.getState().updateSpacePageLocation(threadRef, {
          environmentId: target.environmentId,
          pageId: target.pageId,
          spaceId: current.page.spaceId,
        });
    }
    const params = router.state.matches.at(-1)?.params ?? {};
    const search = validateSpacePageSearch(router.state.location.search);
    if (
      fullPage &&
      "environmentId" in params &&
      params.environmentId === target.environmentId &&
      "spaceId" in params &&
      params.spaceId === target.spaceId &&
      "pageId" in params &&
      params.pageId === target.pageId &&
      search.block === target.blockId &&
      current.page.spaceId !== target.spaceId
    )
      void router.navigate({
        to: "/spaces/$environmentId/$spaceId/$pageId",
        params: { ...target, spaceId: current.page.spaceId },
        search: target.blockId ? { block: target.blockId } : {},
        replace: true,
      });
  }, [query.data, query.isSuccess, query.isPending, target, threadRef, fullPage, router]);
  const registry = useContext(RegistryContext);
  const canRecord = useAtomValue(
    spacesEnvironment.recordRecent.permissionAtom(target.environmentId),
  );
  const recentEnabled =
    environment?.serverConfig?.environment.capabilities.spaces?.features?.recents === true;
  const pageReady = query.isSuccess && !query.isPending && !!query.data?.current();
  const recordedPage = useRef<string | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Record a successfully opened page in the environment's shared recents.
  useEffect(() => {
    const key = JSON.stringify([target.environmentId, target.pageId]);
    if (!recentEnabled || !canRecord || !pageReady || recordedPage.current === key || peek) return;
    recordedPage.current = key;
    void runAtomCommand(registry, spacesEnvironment.recordRecent, {
      environmentId: target.environmentId,
      input: { environmentId: target.environmentId, pageId: target.pageId },
    }).then((result) => {
      if (result._tag === "Success")
        registry.update(
          spacesEnvironment.libraryChanged(target.environmentId),
          (value) => value + 1,
        );
    });
  }, [registry, target.environmentId, target.pageId, recentEnabled, canRecord, pageReady, peek]);
  if (!canBrowseSpaces(availability)) return <SpacesUnavailable availability={availability} />;
  if (query.error)
    return (
      <>
        <PageBar fullPage={fullPage} />
        <PageColumn fullPage={fullPage} fullWidth={fullWidth}>
          <p role="alert">{query.error}</p>
          <Button variant="outline" size="sm" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
          {children}
        </PageColumn>
      </>
    );
  const current = query.isSuccess ? query.data?.current() : null;
  // Edits to the title and icon check the last good location, so a refetch in flight does not drop them.
  const liveLocation = () => (query.isSuccess ? query.data?.current() : null);
  // Same element positions as the loaded page, so the document below never remounts when the location arrives.
  if (!current)
    return (
      <>
        <PageBar fullPage={fullPage} />
        <PageColumn fullPage={fullPage} fullWidth={fullWidth}>
          {null}
          <div className="group/icon" role="status" aria-label={gt`Loading page`}>
            <SpaceTitleSkeleton />
          </div>
          {null}
          <div className="mt-4">{children}</div>
        </PageColumn>
      </>
    );
  const { page, space, ancestors } = current;
  // A row has no place in the page tree: it lives in its database, on the page that hosts it.
  const isRow = page.row !== undefined;
  const resolvedTarget = { ...target, spaceId: page.spaceId };
  const crumb = "truncate rounded-sm hover:text-foreground";
  const focusTitle = locationState.focusTitle === page.id && page.title === "";
  return (
    <>
      <PageBar
        fullPage={fullPage}
        breadcrumb={
          <nav
            aria-label={gt`Page location`}
            className="flex min-w-0 items-center gap-1 overflow-hidden text-sm text-muted-foreground"
          >
            <Link
              to="/spaces/$environmentId/$spaceId"
              params={{ environmentId: target.environmentId, spaceId: space.id }}
              className={cn(crumb, "max-w-40 max-sm:hidden")}
            >
              {space.title}
            </Link>
            {ancestors.map((ancestor) => (
              <Fragment key={ancestor.id}>
                <ChevronRightIcon className="size-3.5 shrink-0 max-sm:hidden" aria-hidden />
                <Link
                  to="/spaces/$environmentId/$spaceId/$pageId"
                  params={{
                    environmentId: target.environmentId,
                    spaceId: ancestor.spaceId,
                    pageId: ancestor.id,
                  }}
                  search={{}}
                  className={cn(crumb, "max-w-40 max-sm:hidden")}
                >
                  {ancestor.icon ? `${ancestor.icon} ` : ""}
                  {ancestor.title || gt`Untitled page`}
                </Link>
              </Fragment>
            ))}
            <ChevronRightIcon className="size-3.5 shrink-0 max-sm:hidden" aria-hidden />
            <span aria-current="page" className="truncate text-foreground">
              {page.icon ? `${page.icon} ` : ""}
              {page.title || gt`Untitled page`}
            </span>
          </nav>
        }
      >
        <SpacePageEditedBy environmentId={target.environmentId} page={page} />
        <SpacePageAgentChanges activity={activity} />
        <SpaceAgentReviewButton environmentId={target.environmentId} pageId={page.id} />
        <SpacePageSessions environmentId={target.environmentId} pageId={page.id} />
        <SpaceCommentsButton environmentId={target.environmentId} pageId={page.id} />
        <SpaceDriveSyncStatus
          environmentId={target.environmentId}
          spaceId={page.spaceId}
          pageId={page.id}
        />
        <SpacePageShareStatus environmentId={target.environmentId} pageId={page.id} />
        <SpacePinButton environmentId={target.environmentId} page={page} />
        <SpacePageMenu
          target={resolvedTarget}
          page={page}
          isRow={isRow}
          isV2={version === 2}
          fullPage={fullPage}
          peek={peek !== undefined}
          history={history}
          structure={structure}
          recovery={recovery}
          liveSpaceId={() => liveLocation()?.page.spaceId ?? null}
          onOpenPage={onOpenPage}
        />
      </PageBar>
      <PageColumn fullPage={fullPage} fullWidth={fullWidth}>
        {version === 2 ? (
          <Suspense fallback={null}>
            {isRow ? null : (
              <SpaceStructureControls
                ref={structure}
                key={JSON.stringify([target.environmentId, target.pageId])}
                target={resolvedTarget}
                location={page.location}
                current={() => {
                  const live = query.isPending ? null : query.data?.current();
                  return (
                    live?.page.id === target.pageId &&
                    live.page.spaceId === resolvedTarget.spaceId &&
                    (live.page.location?.kind === "root" || live.page.location?.kind === "child")
                  );
                }}
              />
            )}
            <SpaceRecoveryControls
              ref={recovery}
              key={target.environmentId}
              environmentId={target.environmentId}
              pageId={target.pageId}
              spaceId={resolvedTarget.spaceId}
              parentPageId={
                current.row?.hostPageId ??
                (page.location?.kind === "child" ? page.location.parentPageId : null)
              }
              current={() => {
                const live = query.isPending ? null : query.data?.current();
                return (
                  live?.page.id === target.pageId && live.page.spaceId === resolvedTarget.spaceId
                );
              }}
            />
          </Suspense>
        ) : null}
        <div className="group/icon">
          <Suspense
            fallback={page.icon ? <span className="block text-6xl">{page.icon}</span> : null}
          >
            <PageIconField
              environmentId={target.environmentId}
              page={page}
              current={() => {
                const live = liveLocation();
                return (
                  live?.page.id === target.pageId && live.page.spaceId === resolvedTarget.spaceId
                );
              }}
            />
          </Suspense>
          <h1>
            <Suspense
              fallback={
                <span className="block text-4xl font-bold">{page.title || gt`Untitled`}</span>
              }
            >
              <PageTitleField
                environmentId={target.environmentId}
                page={page}
                autoFocus={focusTitle}
                current={() => {
                  const live = liveLocation();
                  return (
                    live?.page.id === target.pageId && live.page.spaceId === resolvedTarget.spaceId
                  );
                }}
              />
            </Suspense>
          </h1>
        </div>
        {isRow ? (
          <Suspense fallback={null}>
            <RowProperties environmentId={target.environmentId} pageId={page.id} />
          </Suspense>
        ) : null}
        <div className="mt-4">{children}</div>
        <SpacePageBacklinks
          key={page.id}
          environmentId={target.environmentId}
          pageId={page.id}
          spaceId={page.spaceId}
          onOpenPage={onOpenPage}
        />
      </PageColumn>
    </>
  );
}
