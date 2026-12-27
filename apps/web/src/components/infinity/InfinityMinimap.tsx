// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import {
  infinityMinimapFrame,
  infinityMinimapPaneRect,
  type InfinityCamera,
  type InfinityDesktop,
  type InfinityMetrics,
  type InfinityPane,
} from "@t3tools/client-runtime/infinityStore";
import { useGT } from "gt-react";

export function InfinityMinimap({
  desktop,
  camera,
  metrics,
  waiting,
  reveal,
}: {
  desktop: InfinityDesktop;
  camera: InfinityCamera;
  metrics: InfinityMetrics;
  waiting: ReadonlySet<string>;
  reveal: (pane: InfinityPane) => void;
}) {
  const gt = useGT();
  const frame = infinityMinimapFrame(desktop.panes, 150, 92);
  if (!frame) return null;
  const scale = frame.scale / camera.zoom;
  return (
    <div
      className="absolute right-12 bottom-3 overflow-hidden rounded-lg border bg-background/90 shadow-md"
      style={{ width: frame.width, height: frame.height }}
    >
      {desktop.panes.map((pane, index) => (
        <button
          type="button"
          key={pane.id}
          aria-label={gt`Show pane ${{ number: index + 1 }}`}
          onClick={() => reveal(pane)}
          className={
            waiting.has(pane.id)
              ? "absolute bg-warning"
              : "absolute bg-primary/35 hover:bg-primary aria-pressed:bg-primary"
          }
          aria-pressed={pane.id === desktop.focusedPaneId}
          style={infinityMinimapPaneRect(frame, pane)}
        />
      ))}
      <div
        className="pointer-events-none absolute border border-primary bg-primary/5"
        style={{
          left: -camera.x * scale - frame.worldLeft * frame.scale,
          top: -camera.y * scale - frame.worldTop * frame.scale,
          width: metrics.width * scale,
          height: metrics.height * scale,
        }}
      />
    </div>
  );
}
