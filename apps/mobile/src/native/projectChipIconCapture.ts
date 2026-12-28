import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useRef, type RefObject } from "react";

export interface PendingTile<TContent = unknown> {
  readonly key: number;
  readonly content: TContent;
  readonly finish: (base64?: string) => void;
}

export interface CapturableSvg {
  readonly toDataURL: (callback: (base64: string) => void, options?: object) => void;
}

export class ProjectIconRasterizeError extends Schema.TaggedError<ProjectIconRasterizeError>()(
  "ProjectIconRasterizeError",
  { cause: Schema.Defect() },
) {}

let nextTileKey = 0;
let pendingTiles: ReadonlyArray<PendingTile> = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function subscribePendingTiles(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPendingTiles<TContent>(): ReadonlyArray<PendingTile<TContent>> {
  return pendingTiles as ReadonlyArray<PendingTile<TContent>>;
}

export function rasterizeTile<TContent>(content: TContent) {
  return Effect.callback<string, ProjectIconRasterizeError>((resume) => {
    const remove = () => {
      pendingTiles = pendingTiles.filter((pending) => pending !== tile);
      notify();
    };
    const tile: PendingTile<TContent> = {
      key: nextTileKey++,
      content,
      finish(base64) {
        remove();
        resume(
          base64
            ? Effect.succeed(`data:image/png;base64,${base64.replace(/\s/g, "")}`)
            : Effect.fail(new ProjectIconRasterizeError({ cause: new Error("No image data") })),
        );
      },
    };
    pendingTiles = [...pendingTiles, tile];
    queueMicrotask(notify);
    return Effect.sync(remove);
  });
}

export function useTileCapture<TSvg extends CapturableSvg>(
  tile: PendingTile,
  options: { readonly width: number; readonly height: number } | undefined,
): RefObject<TSvg | null> {
  const svgRef = useRef<TSvg | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules one frame-deferred native SVG capture and cancels it if the view unmounts before the frame runs
  useLayoutEffect(() => {
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      const svg = svgRef.current;
      if (cancelled || !svg) return;
      try {
        svg.toDataURL(tile.finish, options);
      } catch {
        tile.finish();
      }
    });
    return () => {
      // Leave the tile pending so a recreated Android activity root can capture it instead of
      // failing the chip icon.
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [tile, options]);

  return svgRef;
}
