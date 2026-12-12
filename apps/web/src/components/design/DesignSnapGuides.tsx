import type { SnapGuide } from "@t3tools/shared/designLayout";

import type { CanvasView } from "./designCanvas.logic";

export function DesignSnapGuides(props: {
  readonly guides: ReadonlyArray<SnapGuide>;
  readonly view: CanvasView;
}) {
  if (props.guides.length === 0) return null;
  const { view } = props;
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      {props.guides.map((guide) =>
        guide.orientation === "vertical" ? (
          <div
            key={`v:${guide.position}:${guide.start}:${guide.end}`}
            className="absolute w-px bg-primary/75"
            style={{
              left: view.x + guide.position * view.zoom,
              top: view.y + guide.start * view.zoom,
              height: Math.max(1, (guide.end - guide.start) * view.zoom),
            }}
          />
        ) : (
          <div
            key={`h:${guide.position}:${guide.start}:${guide.end}`}
            className="absolute h-px bg-primary/75"
            style={{
              left: view.x + guide.start * view.zoom,
              top: view.y + guide.position * view.zoom,
              width: Math.max(1, (guide.end - guide.start) * view.zoom),
            }}
          />
        ),
      )}
    </div>
  );
}
