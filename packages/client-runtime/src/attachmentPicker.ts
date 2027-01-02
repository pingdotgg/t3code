import { msg, part, plural, type M } from "gt-i18n";

/** A tile that can be chosen: a library photo id, a captured photo id, or a desktop recent-media id. */
export type SelectionId = string;

/** Whether an active iOS drag-to-select gesture adds or removes photos across the swept range. */
export type DragSelectionMode = "select" | "deselect";

/**
 * Pure algebraic state for an active drag-to-select gesture across the photo grid.
 * Items inside `[anchor, current]` take `mode`; items outside revert cleanly to `baseline`.
 */
export interface DragSelectionSession {
  readonly baseline: readonly SelectionId[];
  readonly anchorId: SelectionId;
  readonly anchorIndex: number;
  readonly currentIndex: number;
  readonly mode: DragSelectionMode;
}

export interface DragSelectionUpdate {
  readonly session: DragSelectionSession;
  readonly selected: readonly SelectionId[];
  /** True when a select-mode range tried to add more photos than the remaining cap allowed. */
  readonly hitLimit: boolean;
}

export interface PhotoGridMetrics {
  readonly columns: number;
  readonly side: number;
  readonly gap: number;
  readonly leadingCount: number;
  readonly photoCount: number;
  readonly contentInsetLeft?: number | undefined;
  readonly contentInsetTop?: number | undefined;
}

export type CameraPosition = "back" | "front";

/** `unavailable`: this device or build cannot read the library directly, so there is nothing to ask for. */
export type PhotosAccess =
  | "all"
  | "limited"
  | "denied"
  | "restricted"
  | "undetermined"
  | "unavailable";

export type CameraAccess = "granted" | "denied" | "restricted" | "undetermined" | "unavailable";

export interface MediaAccess {
  readonly photos: PhotosAccess;
  readonly camera: CameraAccess;
}

export interface CameraState {
  readonly status: "off" | "starting" | "running" | "paused" | "failed";
  readonly position: CameraPosition;
  readonly canFlip: boolean;
  readonly reason: string | null;
}

export interface RecentPhoto {
  readonly id: string;
  /** Milliseconds since 1970; null when the library does not know. */
  readonly createdAt: number | null;
  readonly isScreenshot: boolean;
  readonly mediaType?: "photo" | "video" | undefined;
  /** Duration in seconds for videos; null or undefined for photos. */
  readonly duration?: number | null | undefined;
}

export interface PickedPhoto {
  readonly uri: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly mediaType?: "photo" | "video" | undefined;
  readonly duration?: number | null | undefined;
}

export interface CapturedPhotoEntry {
  readonly id: string;
  readonly createdAt: number;
  /** Null while the camera is still finishing the capture. */
  readonly image: PickedPhoto | null;
  readonly capturing: boolean;
  /** Optional PhotoKit asset identifier if saved to the library, used to deduplicate recents. */
  readonly assetId?: string | null | undefined;
}

export interface FeedPhoto extends RecentPhoto {
  /** Local file URI for a photo taken in this sheet; null while still capturing; undefined for library photos. */
  readonly uri?: string | null | undefined;
  /** True while the optimistic tile is waiting for the camera file. */
  readonly capturing?: boolean | undefined;
  readonly assetId?: string | null | undefined;
}

/**
 * Algebraic model of what the app may read of the photo library.
 * `systemOnly` marks platforms where photos come only through the system picker (e.g. Android).
 */
export type PhotoAccess =
  | { readonly kind: "full" }
  | { readonly kind: "limited" }
  | { readonly kind: "none"; readonly reason: "denied" | "restricted" | "systemOnly" };

/** Secondary screens or stacked modals the attachment sheet yields to while staying alive underneath. */
export type ExternalSource = "scanner" | "files" | "library" | "secret" | "folder" | "camera";

/**
 * Algebraic state machine for the unified attachment sheet.
 * While `external` is active, the live camera stops so system screens (like the document scanner)
 * can own hardware exclusively and any selected photos stay parked outside the mode.
 */
export type SheetMode =
  | { readonly kind: "grid"; readonly selected: readonly SelectionId[] }
  | {
      readonly kind: "fullCamera";
      readonly facing: CameraPosition;
      readonly selected: readonly SelectionId[];
    }
  | {
      readonly kind: "external";
      readonly source: ExternalSource;
      readonly selected: readonly SelectionId[];
    };

/** What the sheet can offer for photo access besides its own recents grid. */
export type PhotoAccessAction = "library" | "manage" | "settings";

/** Algebraic capability flags owned by state and composed into the attach surfaces. */
export interface AttachmentCapabilities {
  readonly supportsCamera: boolean;
  readonly supportsFiles: boolean;
  readonly supportsScan: boolean;
  readonly supportsSecret: boolean;
  readonly supportsFolder: boolean;
  readonly supportsPhotoLibrary: boolean;
}

export const CAMERA_TILE = "camera";
export const ACTIONS_TILE = "actions";
export const SECRET_TILE = "secret";

export type PhotoSheetLeadingTile = typeof CAMERA_TILE | typeof ACTIONS_TILE | typeof SECRET_TILE;

export type PhotoSheetTile = PhotoSheetLeadingTile | FeedPhoto;

export type SourceSheetRowTile = "camera" | "actions" | "photos";

export interface SourceSheetLayout {
  readonly rowTiles: readonly SourceSheetRowTile[];
  readonly showSecretRow: boolean;
}

export type DesktopAttachTile = "files" | "folder" | "secret" | "camera";

const DEFAULT_ATTACHMENT_SELECTION_LIMIT = 10;
const LIMITED_CARD_MAX_ROWS = 2;

export function photoAccessOf(photos: PhotosAccess): PhotoAccess | null {
  switch (photos) {
    case "all":
      return { kind: "full" };
    case "limited":
      return { kind: "limited" };
    case "denied":
    case "restricted":
      return { kind: "none", reason: photos };
    case "unavailable":
      return { kind: "none", reason: "systemOnly" };
    case "undetermined":
      return null;
  }
}

export function showsRecents(access: PhotoAccess | null): boolean {
  return access?.kind === "full" || access?.kind === "limited";
}

export function photoAccessActions(access: PhotoAccess | null): readonly PhotoAccessAction[] {
  if (access?.kind === "limited") return ["library", "manage"];
  if (access?.kind === "none" && access.reason === "denied") return ["library", "settings"];
  return ["library"];
}

export function initialSheetMode(): SheetMode {
  return { kind: "grid", selected: [] };
}

export function selectedIn(mode: SheetMode): readonly SelectionId[] {
  return mode.selected;
}

/** The sheet's camera runs only while the grid or full camera is active, never under a system screen. */
export function isCameraLive(mode: SheetMode): boolean {
  return mode.kind !== "external";
}

export function withSelected(mode: SheetMode, selected: readonly SelectionId[]): SheetMode {
  if (mode.selected === selected) return mode;
  return { ...mode, selected };
}

export function enterFullCamera(mode: SheetMode, facing: CameraPosition = "back"): SheetMode {
  if (mode.kind !== "grid") return mode;
  return { kind: "fullCamera", facing, selected: mode.selected };
}

export function exitFullCamera(mode: SheetMode): SheetMode {
  if (mode.kind !== "fullCamera") return mode;
  return { kind: "grid", selected: mode.selected };
}

export function flipFacing(mode: SheetMode): SheetMode {
  if (mode.kind !== "fullCamera") return mode;
  return {
    kind: "fullCamera",
    facing: mode.facing === "back" ? "front" : "back",
    selected: mode.selected,
  };
}

export function beginExternal(mode: SheetMode, source: ExternalSource): SheetMode {
  if (mode.kind === "external") return mode;
  return { kind: "external", source, selected: mode.selected };
}

export function endExternal(mode: SheetMode): SheetMode {
  if (mode.kind !== "external") return mode;
  return { kind: "grid", selected: mode.selected };
}

/**
 * Direct 1-tap open rule: tapping `+` opens the unified Attach sheet immediately when the sheet
 * host is available and at least one source can be offered, eliminating intermediate popover menus.
 */
export function shouldOpenAttachmentDirectly(options: {
  readonly attachmentSheetAvailable: boolean;
  readonly hasAnySource: boolean;
}): boolean {
  return options.attachmentSheetAvailable && options.hasAnySource;
}

/**
 * Keeps `+` enabled while a response streams whenever follow-up queuing is allowed.
 */
export function composerAttachmentButtonDisabled(options: {
  readonly disabled: boolean;
  readonly submitting?: boolean | undefined;
  readonly allowQueueWhileSubmitting?: boolean | undefined;
}): boolean {
  return options.disabled || (Boolean(options.submitting) && !options.allowQueueWhileSubmitting);
}

/**
 * Builds the flat tile list for the edge-to-edge photo sheet:
 * Row 1 leads with Camera (cell 1), Scan/Files ActionTile when enabled (cell 2),
 * and Secret tile when offered by the environment (cell 3), followed by recent photos.
 */
export function buildPhotoSheetTiles(
  photos: readonly FeedPhoto[],
  capabilities: {
    readonly showCameraTile?: boolean | undefined;
    readonly showActionsTile: boolean;
    readonly showSecretTile: boolean;
  },
): readonly PhotoSheetTile[] {
  const leading: PhotoSheetLeadingTile[] = [];
  if (capabilities.showCameraTile !== false) leading.push(CAMERA_TILE);
  if (capabilities.showActionsTile) leading.push(ACTIONS_TILE);
  if (capabilities.showSecretTile) leading.push(SECRET_TILE);
  return [...leading, ...photos];
}

/** Builds the card-row layout for platforms without direct photo-grid access (Android). */
export function buildSourceSheetLayout(capabilities: {
  readonly showCameraTile?: boolean | undefined;
  readonly showActionsTile: boolean;
  readonly showPhotoLibraryTile?: boolean | undefined;
  readonly showSecretTile: boolean;
}): SourceSheetLayout {
  const rowTiles: SourceSheetRowTile[] = [];
  if (capabilities.showCameraTile !== false) rowTiles.push("camera");
  if (capabilities.showActionsTile) rowTiles.push("actions");
  if (capabilities.showPhotoLibraryTile !== false) rowTiles.push("photos");
  return {
    rowTiles,
    showSecretRow: capabilities.showSecretTile,
  };
}

/** Builds the Row-1 square action tiles for Mac/Desktop/Web attach surfaces. */
export function buildDesktopAttachTiles(capabilities: {
  readonly supportsFiles: boolean;
  readonly supportsFolder: boolean;
  readonly supportsSecret: boolean;
  readonly supportsCamera: boolean;
}): readonly DesktopAttachTile[] {
  const tiles: DesktopAttachTile[] = [];
  if (capabilities.supportsFiles) tiles.push("files");
  if (capabilities.supportsFolder) tiles.push("folder");
  if (capabilities.supportsSecret) tiles.push("secret");
  if (capabilities.supportsCamera) tiles.push("camera");
  return tiles;
}

export function selectionLimit(options: {
  readonly multiple?: boolean | undefined;
  readonly maxFiles?: number | undefined;
  readonly defaultLimit?: number | undefined;
}): number {
  if (options.multiple === false) return 1;
  if (
    options.maxFiles !== undefined &&
    Number.isFinite(options.maxFiles) &&
    options.maxFiles >= 1
  ) {
    return Math.floor(options.maxFiles);
  }
  return options.defaultLimit ?? DEFAULT_ATTACHMENT_SELECTION_LIMIT;
}

/**
 * Taps a photo. A chosen one is dropped and the rest shift down; a new one goes last.
 * At the limit, returns the exact same array reference.
 */
export function toggleSelection(
  selection: readonly SelectionId[],
  id: SelectionId,
  limit: number,
): readonly SelectionId[] {
  if (selection.includes(id)) return selection.filter((chosen) => chosen !== id);
  return selection.length >= limit ? selection : [...selection, id];
}

export function shouldBeginPhotoDragSelection(options: {
  readonly limit: number;
  readonly isBusy: boolean;
  readonly photoCount: number;
}): boolean {
  return !options.isBusy && options.limit > 1 && options.photoCount > 0;
}

/**
 * Resolves a content-space point on the photo grid to a selectable photo index.
 * With `clamp: false` (gesture start), returns null for leading non-photo tiles
 * (Camera, Scan/Files, Secret) and out-of-bounds areas. With `clamp: true` (active drag),
 * clamps cleanly into `[0, photoCount - 1]` so sweeping over Row 1 or past edges stays continuous.
 */
export function photoGridIndexAtPoint(
  point: { readonly x: number; readonly y: number },
  metrics: PhotoGridMetrics,
  options?: { readonly clamp?: boolean | undefined },
): number | null {
  const { columns, side, gap, leadingCount, photoCount } = metrics;
  if (!(columns > 0) || !(side > 0) || !(photoCount > 0)) return null;
  const safeGap = Math.max(0, gap);
  const pitch = side + safeGap;
  const x = point.x - (metrics.contentInsetLeft ?? 0);
  const y = point.y - (metrics.contentInsetTop ?? 0);
  const clamp = options?.clamp === true;
  const totalWidth = columns * side + Math.max(0, columns - 1) * safeGap;

  if (!clamp) {
    if (x < 0 || x > totalWidth || y < 0) return null;
    const col = Math.min(columns - 1, Math.floor(x / pitch));
    const row = Math.floor(y / pitch);
    const photoIndex = row * columns + col - Math.max(0, leadingCount);
    if (photoIndex < 0 || photoIndex >= photoCount) return null;
    return photoIndex;
  }

  const col = Math.max(0, Math.min(columns - 1, Math.floor(x / pitch)));
  const row = Math.max(0, Math.floor(y / pitch));
  const photoIndex = row * columns + col - Math.max(0, leadingCount);
  return Math.max(0, Math.min(photoCount - 1, photoIndex));
}

function resolveDragAnchorIndex(
  photos: readonly Pick<RecentPhoto, "id">[],
  session: DragSelectionSession,
): number {
  if (photos[session.anchorIndex]?.id === session.anchorId) {
    return session.anchorIndex;
  }
  const moved = photos.findIndex((photo) => photo.id === session.anchorId);
  if (moved >= 0) return moved;
  return Math.max(0, Math.min(photos.length - 1, session.anchorIndex));
}

function computeDragSelection(
  photos: readonly Pick<RecentPhoto, "id">[],
  session: DragSelectionSession,
  maxSelectable: number,
): DragSelectionUpdate {
  if (photos.length === 0) {
    return { session, selected: session.baseline, hitLimit: false };
  }
  const anchor = resolveDragAnchorIndex(photos, session);
  const current = Math.max(0, Math.min(photos.length - 1, session.currentIndex));
  const nextSession: DragSelectionSession =
    anchor === session.anchorIndex && current === session.currentIndex
      ? session
      : { ...session, anchorIndex: anchor, currentIndex: current };

  const step = current >= anchor ? 1 : -1;
  const rangeIds: SelectionId[] = [];
  for (let index = anchor; ; index += step) {
    const photo = photos[index];
    if (photo) rangeIds.push(photo.id);
    if (index === current) break;
  }

  if (nextSession.mode === "deselect") {
    const rangeSet = new Set(rangeIds);
    const selected = nextSession.baseline.filter((id) => !rangeSet.has(id));
    return { session: nextSession, selected, hitLimit: false };
  }

  const cap = Math.max(0, maxSelectable);
  const selected: SelectionId[] = [...nextSession.baseline];
  const seen = new Set<SelectionId>(selected);
  let hitLimit = false;
  for (const id of rangeIds) {
    if (seen.has(id)) continue;
    if (selected.length < cap) {
      selected.push(id);
      seen.add(id);
    } else {
      hitLimit = true;
    }
  }
  return { session: nextSession, selected, hitLimit };
}

/**
 * Begins an iOS-style drag-to-select gesture anchored at `anchorIndex`.
 * An unselected anchor enters "select" mode; an already-selected anchor enters "deselect" mode.
 * Sweeps immediately to `currentIndex` when activation slop crossed a tile boundary.
 */
export function beginDragSelection(
  photos: readonly Pick<RecentPhoto, "id">[],
  currentSelection: readonly SelectionId[],
  anchorIndex: number,
  maxSelectable: number,
  currentIndex = anchorIndex,
): DragSelectionUpdate | null {
  if (anchorIndex < 0 || anchorIndex >= photos.length) return null;
  const anchor = photos[anchorIndex];
  if (!anchor) return null;
  const clampedCurrent = Math.max(0, Math.min(photos.length - 1, currentIndex));
  const mode: DragSelectionMode = currentSelection.includes(anchor.id) ? "deselect" : "select";
  const session: DragSelectionSession = {
    baseline: currentSelection,
    anchorId: anchor.id,
    anchorIndex,
    currentIndex: clampedCurrent,
    mode,
  };
  return computeDragSelection(photos, session, maxSelectable);
}

/**
 * Advances or reverses an active drag-to-select gesture to `currentIndex`.
 * Pulling back toward or past the anchor restores baseline state for vacated items.
 */
export function updateDragSelection(
  photos: readonly Pick<RecentPhoto, "id">[],
  session: DragSelectionSession,
  currentIndex: number,
  maxSelectable: number,
): DragSelectionUpdate {
  if (photos.length === 0) {
    return { session, selected: session.baseline, hitLimit: false };
  }
  const clampedCurrent = Math.max(0, Math.min(photos.length - 1, currentIndex));
  return computeDragSelection(photos, { ...session, currentIndex: clampedCurrent }, maxSelectable);
}

/** Drops photos that left the library, preserving reference equality when none were removed. */
export function keepAvailable(
  selection: readonly SelectionId[],
  available: ReadonlySet<SelectionId>,
): readonly SelectionId[] {
  return selection.every((id) => available.has(id))
    ? selection
    : selection.filter((id) => available.has(id));
}

/** Places session-captured photos newest-first ahead of library recents, deduplicating by id/assetId. */
export function mergeFeedPhotos(
  captured: readonly CapturedPhotoEntry[],
  recents: readonly RecentPhoto[],
): readonly FeedPhoto[] {
  if (captured.length === 0) return recents;
  const seen = new Set<string>();
  const head: FeedPhoto[] = [];
  for (const entry of captured) {
    seen.add(entry.id);
    if (entry.assetId) seen.add(entry.assetId);
    head.push({
      id: entry.id,
      createdAt: entry.createdAt,
      isScreenshot: false,
      uri: entry.image?.uri ?? null,
      capturing: entry.capturing,
      assetId: entry.assetId ?? null,
    });
  }
  const tail = recents.filter((photo) => !seen.has(photo.id));
  return [...head, ...tail];
}

export function selectCapturedPhoto(
  selection: readonly SelectionId[],
  id: SelectionId,
  limit: number,
): readonly SelectionId[] {
  if (selection.includes(id)) return selection;
  return selection.length >= limit ? selection : [...selection, id];
}

export function assembleSelectedImages<T>(
  selection: readonly SelectionId[],
  resolved: ReadonlyMap<SelectionId, T>,
): { readonly images: readonly T[]; readonly failed: readonly SelectionId[] } {
  const images: T[] = [];
  const failed: SelectionId[] = [];
  for (const id of selection) {
    const image = resolved.get(id);
    if (image !== undefined) images.push(image);
    else failed.push(id);
  }
  return { images, failed };
}

export function gridForWidth(
  width: number,
  options?: {
    readonly gap?: number | undefined;
    readonly minTile?: number | undefined;
    readonly minColumns?: number | undefined;
  },
): { readonly columns: number; readonly side: number } {
  const gap = options?.gap ?? 2;
  const minTile = options?.minTile ?? 110;
  const minColumns = options?.minColumns ?? 3;
  if (!(width > 0)) return { columns: minColumns, side: 0 };
  const columns = Math.max(minColumns, Math.floor((width + gap) / (minTile + gap)));
  return { columns, side: (width - gap * (columns - 1)) / columns };
}

export function initialGridFrame(
  windowWidth: number,
  headerHeight: number,
  insets?: { readonly left: number; readonly right: number },
): { readonly top: number; readonly width: number } {
  const safeLeft = Math.max(0, insets?.left ?? 0);
  const safeRight = Math.max(0, insets?.right ?? 0);
  const innerWidth = windowWidth > 0 ? Math.max(0, windowWidth - safeLeft - safeRight) : 0;
  return { top: headerHeight, width: innerWidth };
}

export function gridRowCount(tileCount: number, columns: number): number {
  if (!(columns > 0) || !(tileCount > 0)) return 0;
  return Math.ceil(tileCount / columns);
}

export interface LimitedAccessCardInput {
  readonly hasManageAction: boolean;
  readonly tileCount: number;
  readonly columns: number;
  readonly photosLoaded?: boolean | undefined;
}

/**
 * True when the privacy card replaces the compact limited-access banner:
 * limited access is active and the grid fills at most two rows.
 */
export function shouldShowLimitedAccessCard({
  hasManageAction,
  tileCount,
  columns,
  photosLoaded = true,
}: LimitedAccessCardInput): boolean {
  if (!hasManageAction || !photosLoaded || !(columns > 0)) return false;
  return gridRowCount(tileCount, columns) <= LIMITED_CARD_MAX_ROWS;
}

export interface LimitedAccessCardCopy {
  readonly title: string;
  readonly body: string;
  readonly action: string;
  readonly actionHint: string;
  readonly caption: string | null;
}

/** Formats a video duration in seconds as `m:ss` or `h:mm:ss`, returning `""` when unknown. */
export function formatVideoDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
  const totalSeconds = Math.max(0, Math.round(seconds));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSecs}`;
  }
  return `${minutes}:${paddedSecs}`;
}

export interface AttachmentSelectionCounts {
  readonly photos: number;
  readonly videos: number;
  readonly others?: number | undefined;
}

/** Tallies how many selected tile ids are photos versus videos in the current feed. */
export function countSelectedMedia(
  selection: readonly SelectionId[],
  items: readonly {
    readonly id: SelectionId;
    readonly mediaType?: "photo" | "video" | undefined;
  }[],
): { readonly photos: number; readonly videos: number } {
  const byId = new Map(items.map((item) => [item.id, item.mediaType]));
  let photos = 0;
  let videos = 0;
  for (const id of selection) {
    if (byId.get(id) === "video") videos += 1;
    else photos += 1;
  }
  return { photos, videos };
}

export function limitedAccessCardCopy(
  options: { readonly hasLibrary: boolean; readonly allowVideos?: boolean | undefined },
  resolve: M,
): LimitedAccessCardCopy {
  if (options.allowVideos) {
    return {
      title: resolve(msg("Only share what T3 Code needs")),
      body: resolve(
        msg(
          "Your library stays private. T3 Code sees only the photos and videos you choose and uploads only what you add to a message.",
        ),
      ),
      action: resolve(msg("Choose more photos & videos")),
      actionHint: resolve(msg("Opens iOS to change which photos and videos T3 Code can see")),
      caption: options.hasLibrary
        ? resolve(msg("Or use Library above to pick once without changing access."))
        : null,
    };
  }
  return {
    title: resolve(msg("Only share what T3 Code needs")),
    body: resolve(
      msg(
        "Your library stays private. T3 Code sees only the photos you choose and uploads only what you add to a message.",
      ),
    ),
    action: resolve(msg("Choose more photos")),
    actionHint: resolve(msg("Opens iOS to change which photos T3 Code can see")),
    caption: options.hasLibrary
      ? resolve(msg("Or use Library above to pick once without changing access."))
      : null,
  };
}

export function attachmentLimitedNote(
  resolve: M,
  options?: { readonly allowVideos?: boolean | undefined },
): string {
  return options?.allowVideos
    ? resolve(msg("T3 Code sees only the photos and videos you chose."))
    : resolve(msg("T3 Code sees only the photos you chose."));
}

export function attachmentDeniedNote(
  options: {
    readonly canScan: boolean;
    readonly allowFiles: boolean;
    readonly allowVideos?: boolean | undefined;
  },
  resolve: M,
): string {
  if (options.allowVideos) {
    if (options.canScan && options.allowFiles) {
      return resolve(
        msg(
          "T3 Code can’t see your photos and videos. Camera, Scan, Library, and Files still work.",
        ),
      );
    }
    if (options.canScan) {
      return resolve(
        msg("T3 Code can’t see your photos and videos. Camera, Scan, and Library still work."),
      );
    }
    if (options.allowFiles) {
      return resolve(
        msg("T3 Code can’t see your photos and videos. Camera, Library, and Files still work."),
      );
    }
    return resolve(msg("T3 Code can’t see your photos and videos. Camera and Library still work."));
  }
  if (options.canScan && options.allowFiles) {
    return resolve(
      msg("T3 Code can’t see your photos. Camera, Scan, Library, and Files still work."),
    );
  }
  if (options.canScan) {
    return resolve(msg("T3 Code can’t see your photos. Camera, Scan, and Library still work."));
  }
  if (options.allowFiles) {
    return resolve(msg("T3 Code can’t see your photos. Camera, Library, and Files still work."));
  }
  return resolve(msg("T3 Code can’t see your photos. Camera and Library still work."));
}

export function attachmentAddLabel(counts: AttachmentSelectionCounts, resolve: M): string {
  const others = counts.others ?? 0;
  const count = counts.photos + counts.videos + others;
  if (others === 0 && counts.videos === 0) {
    return resolve(
      msg`Add ${plural({ count }, { one: part`${{ count }} Photo`, other: part`${{ count }} Photos` })}`,
    );
  }
  if (others === 0 && counts.photos === 0 && counts.videos > 0) {
    return resolve(
      msg`Add ${plural({ count }, { one: part`${{ count }} Video`, other: part`${{ count }} Videos` })}`,
    );
  }
  return resolve(
    msg`Add ${plural({ count }, { one: part`${{ count }} Item`, other: part`${{ count }} Items` })}`,
  );
}

export function attachmentAddingLabel(download: number | null, resolve: M): string {
  if (download === null) return resolve(msg("Adding…"));
  const percent = Math.max(0, Math.min(100, Math.floor(download * 100)));
  return resolve(msg`Downloading from iCloud, ${{ percent }}%`);
}

export function attachmentFullNotice(
  limit: number,
  resolve: M,
  options?: { readonly allowVideos?: boolean | undefined },
): string {
  if (options?.allowVideos) {
    return resolve(
      msg`You can add up to ${plural({ count: limit }, { one: part`${{ count: limit }} item`, other: part`${{ count: limit }} items` })} at a time.`,
    );
  }
  return resolve(
    msg`You can add up to ${plural({ count: limit }, { one: part`${{ count: limit }} photo`, other: part`${{ count: limit }} photos` })} at a time.`,
  );
}

export function attachmentFailedNotice(
  failed: number,
  left: number,
  resolve: M,
  options?: { readonly allowVideos?: boolean | undefined },
): string {
  if (options?.allowVideos) {
    if (left > 0) {
      return resolve(
        msg`${plural({ count: failed }, { one: "One item couldn’t be loaded.", other: part`${{ count: failed }} items couldn’t be loaded.` })} Check your connection and try again, or add the rest.`,
      );
    }
    return resolve(
      msg`${plural({ count: failed }, { one: "One item couldn’t be loaded.", other: part`${{ count: failed }} items couldn’t be loaded.` })} Check your connection and try again.`,
    );
  }
  if (left > 0) {
    return resolve(
      msg`${plural({ count: failed }, { one: "One photo couldn’t be loaded.", other: part`${{ count: failed }} photos couldn’t be loaded.` })} Check your connection and try again, or add the rest.`,
    );
  }
  return resolve(
    msg`${plural({ count: failed }, { one: "One photo couldn’t be loaded.", other: part`${{ count: failed }} photos couldn’t be loaded.` })} Check your connection and try again.`,
  );
}

export function attachmentPhotoAccessibilityLabel(
  photo: Pick<RecentPhoto, "createdAt" | "isScreenshot" | "mediaType" | "duration">,
  locale: string | undefined,
  resolve: M,
): string {
  if (photo.mediaType === "video") {
    const duration = formatVideoDuration(photo.duration);
    if (photo.createdAt === null) {
      return duration ? resolve(msg`Video, ${{ duration }}`) : resolve(msg("Video"));
    }
    const timestamp = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(photo.createdAt);
    return duration
      ? resolve(msg`Video, ${{ duration }}, ${{ timestamp }}`)
      : resolve(msg`Video, ${{ timestamp }}`);
  }
  if (photo.createdAt === null) {
    return photo.isScreenshot ? resolve(msg("Screenshot")) : resolve(msg("Photo"));
  }
  const timestamp = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(photo.createdAt);
  return photo.isScreenshot
    ? resolve(msg`Screenshot, ${{ timestamp }}`)
    : resolve(msg`Photo, ${{ timestamp }}`);
}
