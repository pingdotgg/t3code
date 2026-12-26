import {
  PREVIEW_VIEWPORT_MAX_AREA,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  type PreviewViewportSetting,
  type PreviewViewportSize,
} from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";

// apps/web's browserViewportLayout, browserDeviceToolbarState and useBrowserViewportResize: the
// device toolbar's typed size, its aspect lock, and resizing the page from its edges.

export const VIEWPORT_RESIZE_RAIL = 10;

export const ResizeDirection = Schema.Literals(["east", "west", "south", "southeast", "southwest"]);
export type ResizeDirection = typeof ResizeDirection.Type;

type SizedViewport = Exclude<PreviewViewportSetting, { readonly _tag: "fill" }>;

export const viewportSettingKey = (setting: PreviewViewportSetting): string =>
  setting._tag === "fill"
    ? "fill"
    : `${setting._tag}:${setting.width}:${setting.height}:${setting._tag === "preset" ? setting.presetId : ""}`;

const clampDimension = (value: number) =>
  Math.min(PREVIEW_VIEWPORT_MAX_DIMENSION, Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, value));

const validAspectRatio = (aspectRatio: number | null): aspectRatio is number =>
  aspectRatio !== null && Number.isFinite(aspectRatio) && aspectRatio > 0;

function resizeAtAspectRatio(
  desired: number,
  aspectRatio: number,
  primaryAxis: "width" | "height",
): PreviewViewportSize {
  const ratio = primaryAxis === "width" ? aspectRatio : 1 / aspectRatio;
  const minimum = Math.ceil(
    Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, PREVIEW_VIEWPORT_MIN_DIMENSION * ratio),
  );
  const maximum = Math.floor(
    Math.min(
      PREVIEW_VIEWPORT_MAX_DIMENSION,
      PREVIEW_VIEWPORT_MAX_DIMENSION * ratio,
      Math.sqrt(PREVIEW_VIEWPORT_MAX_AREA * ratio),
    ),
  );
  let primary = Math.min(maximum, Math.max(minimum, Math.round(desired)));
  let secondary = Math.round(primary / ratio);
  while (primary * secondary > PREVIEW_VIEWPORT_MAX_AREA && primary > minimum) {
    primary -= 1;
    secondary = Math.round(primary / ratio);
  }
  return primaryAxis === "width"
    ? { width: primary, height: secondary }
    : { width: secondary, height: primary };
}

/** apps/web's resizeFreeformViewport: `start` moved by `delta` from `direction`'s edge. */
export function resizeFreeformViewport(
  start: PreviewViewportSize,
  delta: { readonly x: number; readonly y: number },
  direction: ResizeDirection,
  aspectRatio: number | null,
): PreviewViewportSize {
  const horizontalDelta = direction.includes("east")
    ? delta.x
    : direction.includes("west")
      ? -delta.x
      : 0;
  const verticalDelta = direction.includes("south") ? delta.y : 0;
  const desiredWidth = start.width + horizontalDelta;
  const desiredHeight = start.height + verticalDelta;
  if (validAspectRatio(aspectRatio)) {
    const controlsWidth = horizontalDelta !== 0 || direction === "east" || direction === "west";
    const controlsHeight = verticalDelta !== 0 || direction === "south";
    const primaryAxis =
      controlsWidth && !controlsHeight
        ? "width"
        : controlsHeight && !controlsWidth
          ? "height"
          : Math.abs(desiredWidth - start.width) / start.width >=
              Math.abs(desiredHeight - start.height) / start.height
            ? "width"
            : "height";
    return resizeAtAspectRatio(
      primaryAxis === "width" ? desiredWidth : desiredHeight,
      aspectRatio,
      primaryAxis,
    );
  }
  let width = clampDimension(Math.round(desiredWidth));
  let height = clampDimension(Math.round(desiredHeight));
  if (width * height <= PREVIEW_VIEWPORT_MAX_AREA) return { width, height };
  if (Math.abs(horizontalDelta) >= Math.abs(verticalDelta)) {
    width = Math.max(
      PREVIEW_VIEWPORT_MIN_DIMENSION,
      Math.floor(PREVIEW_VIEWPORT_MAX_AREA / height),
    );
  } else {
    height = Math.max(
      PREVIEW_VIEWPORT_MIN_DIMENSION,
      Math.floor(PREVIEW_VIEWPORT_MAX_AREA / width),
    );
  }
  return { width, height };
}

const resizeFromEndRail = (start: number, pointerDelta: number, available: number) => {
  const startEdge = start < available ? (available + start) / 2 : start;
  const targetEdge = startEdge + pointerDelta;
  return targetEdge <= available ? targetEdge * 2 - available : targetEdge;
};

const resizeFromStartRail = (start: number, pointerDelta: number, available: number) => {
  if (start > available) {
    const distanceToFit = start - available;
    return pointerDelta <= distanceToFit
      ? start - pointerDelta
      : available - (pointerDelta - distanceToFit) * 2;
  }
  const targetEdge = (available - start) / 2 + pointerDelta;
  return targetEdge >= 0 ? available - targetEdge * 2 : available - targetEdge;
};

/**
 * apps/web's resizeBrowserViewportFromRail: a drag of a centred page's edge, so the edge follows
 * the pointer while the page fits, then grows past the panel.
 */
export function resizeViewportFromRail(
  start: PreviewViewportSize,
  pointerDelta: { readonly x: number; readonly y: number },
  available: PreviewViewportSize,
  /** The page's on-screen scale, which pointer pixels are divided by. */
  scale: number,
  direction: ResizeDirection,
  aspectRatio: number | null,
): PreviewViewportSize {
  const shown = start.width * scale;
  const desiredWidth = direction.includes("east")
    ? resizeFromEndRail(shown, pointerDelta.x, available.width)
    : direction.includes("west")
      ? resizeFromStartRail(shown, pointerDelta.x, available.width)
      : shown;
  const widthDelta = (desiredWidth - shown) / scale;
  return resizeFreeformViewport(
    start,
    {
      x: direction.includes("west") ? -widthDelta : widthDelta,
      y: direction.includes("south") ? pointerDelta.y / scale : 0,
    },
    direction,
    aspectRatio,
  );
}

/**
 * apps/web's lockedViewportAspectRatio: the ratio chosen at lock time while the viewport still
 * rounds to it, so rounded sizes do not drift the lock; a viewport changed elsewhere gives its own.
 */
export function lockedViewportAspectRatio(
  lockedRatio: number | null,
  viewport: PreviewViewportSetting,
): number | null {
  if (lockedRatio === null || viewport._tag === "fill") return null;
  const { width, height } = viewport;
  return Math.round(width / lockedRatio) === height || Math.round(height * lockedRatio) === width
    ? lockedRatio
    : width / height;
}

/** A resize not yet acknowledged by the server, shown in place of its viewport meanwhile. */
export const ViewportEdit = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  /** The viewport it was made from. */
  sourceKey: Schema.String,
  /** Commits in flight when it was made; their acknowledgements keep it. */
  ackKeys: Schema.Array(Schema.String),
  direction: ResizeDirection,
});
export type ViewportEdit = typeof ViewportEdit.Type;

export const editMatches = (edit: ViewportEdit, viewport: PreviewViewportSetting) => {
  const key = viewportSettingKey(viewport);
  return edit.sourceKey === key || edit.ackKeys.includes(key);
};

/** The viewport shown: an edit made from the server's current one, else that one. */
export const effectiveViewport = (
  viewport: PreviewViewportSetting,
  edit: ViewportEdit | null,
): PreviewViewportSetting =>
  edit !== null && viewport._tag !== "fill" && editMatches(edit, viewport)
    ? { _tag: "freeform", width: edit.width, height: edit.height }
    : viewport;

/**
 * apps/web's arrow keys on a resize handle: 10 px a press, 50 with Shift, from the pending edit
 * when it still applies. Null when the key does nothing there.
 */
export function keyboardResize(input: {
  readonly viewport: PreviewViewportSetting;
  readonly edit: ViewportEdit | null;
  readonly inFlight: ReadonlyArray<string>;
  readonly direction: ResizeDirection;
  readonly key: string;
  readonly shift: boolean;
  readonly aspectRatio: number | null;
}): ViewportEdit | null {
  const shown = effectiveViewport(input.viewport, input.edit);
  if (shown._tag === "fill") return null;
  const { direction } = input;
  const horizontal = direction.includes("east") || direction.includes("west");
  const vertical = direction.includes("south");
  const step = input.shift ? 50 : 10;
  const delta =
    input.key === "ArrowLeft" && horizontal
      ? { x: -step, y: 0 }
      : input.key === "ArrowRight" && horizontal
        ? { x: step, y: 0 }
        : input.key === "ArrowUp" && vertical
          ? { x: 0, y: -step }
          : input.key === "ArrowDown" && vertical
            ? { x: 0, y: step }
            : null;
  if (delta === null) return null;
  const next = resizeFreeformViewport(shown, delta, direction, input.aspectRatio);
  if (next.width === shown.width && next.height === shown.height) return null;
  return {
    ...next,
    sourceKey: viewportSettingKey(input.viewport),
    ackKeys: [...input.inFlight],
    direction,
  };
}

/** The typed size fields; `axis` is the one last typed, which a locked ratio follows. */
export const SizeDraft = Schema.Struct({
  width: Schema.String,
  height: Schema.String,
  axis: Schema.NullOr(Schema.Literals(["width", "height"])),
});
export type SizeDraft = typeof SizeDraft.Type;

/** apps/web's updateCustomDimension: a typed side, with the other following a locked ratio. */
export function typedDimension(
  setting: SizedViewport,
  draft: SizeDraft | null,
  axis: "width" | "height",
  value: string,
  aspectRatio: number | null,
): SizeDraft {
  const next = {
    width: axis === "width" ? value : (draft?.width ?? String(setting.width)),
    height: axis === "height" ? value : (draft?.height ?? String(setting.height)),
    axis,
  };
  const numeric = Number(value);
  if (
    aspectRatio === null ||
    !Number.isInteger(numeric) ||
    numeric < PREVIEW_VIEWPORT_MIN_DIMENSION ||
    numeric > PREVIEW_VIEWPORT_MAX_DIMENSION
  ) {
    return next;
  }
  const resized = resizeFreeformViewport(
    setting,
    axis === "width" ? { x: numeric - setting.width, y: 0 } : { x: 0, y: numeric - setting.height },
    axis === "width" ? "east" : "south",
    aspectRatio,
  );
  return {
    ...next,
    width: axis === "width" ? value : String(resized.width),
    height: axis === "height" ? value : String(resized.height),
  };
}

/** apps/web's custom size: what the fields would apply, and whether the server takes it. */
export function draftSize(
  setting: SizedViewport,
  draft: SizeDraft | null,
  aspectRatio: number | null,
): { readonly width: number; readonly height: number; readonly valid: boolean } {
  const typedWidth = Number(draft?.width ?? setting.width);
  const typedHeight = Number(draft?.height ?? setting.height);
  const { width, height } =
    aspectRatio === null || draft?.axis == null
      ? { width: typedWidth, height: typedHeight }
      : resizeFreeformViewport(
          { width: typedWidth, height: typedHeight },
          { x: 0, y: 0 },
          draft.axis === "height" ? "south" : "east",
          aspectRatio,
        );
  const valid =
    Number.isInteger(typedWidth) &&
    Number.isInteger(typedHeight) &&
    typedWidth >= PREVIEW_VIEWPORT_MIN_DIMENSION &&
    typedWidth <= PREVIEW_VIEWPORT_MAX_DIMENSION &&
    typedHeight >= PREVIEW_VIEWPORT_MIN_DIMENSION &&
    typedHeight <= PREVIEW_VIEWPORT_MAX_DIMENSION &&
    width * height <= PREVIEW_VIEWPORT_MAX_AREA;
  return { width, height, valid };
}

/**
 * Where the desktop draws a sized page in its slot: top-aligned and centred, scaled down to fit,
 * as DesktopPreviewHost lays out its webview.
 */
export function hostedViewportRect(
  slot: PreviewViewportSize,
  viewport: PreviewViewportSize,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const scale = Math.min(1, slot.width / viewport.width, slot.height / viewport.height);
  const width = viewport.width * scale;
  return { x: Math.max(0, (slot.width - width) / 2), y: 0, width, height: viewport.height * scale };
}
