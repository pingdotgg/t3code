// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useGT } from "gt-react";
import { CodeIcon, MinusIcon, PlusIcon, ScanIcon, WorkflowIcon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "../ui/button";

const FIT = { zoom: 100, x: 0, y: 0 };
export function MermaidDiagramViewer({ src, source }: { src: string; source: string }) {
  const gt = useGT();
  const [code, setCode] = useState(false);
  const [position, setPosition] = useState(FIT);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const zoomBy = (delta: number) =>
    setPosition((old) => {
      const zoom = Math.min(300, Math.max(50, old.zoom + delta));
      return { zoom, x: (old.x * zoom) / old.zoom, y: (old.y * zoom) / old.zoom };
    });
  const toggle = code ? gt`Show diagram` : gt`Show code`;
  return (
    <div className="flex h-[var(--media-height)] w-[var(--media-width)] flex-col overflow-hidden rounded-xl bg-background text-foreground shadow-2xl">
      <div className="flex shrink-0 items-center justify-center gap-1 border-b border-border p-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Zoom out`}
          disabled={code || position.zoom === 50}
          onClick={() => zoomBy(-25)}
        >
          <MinusIcon />
        </Button>
        <span aria-live="polite" className="w-12 text-center text-xs tabular-nums">
          {position.zoom}%
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Zoom in`}
          disabled={code || position.zoom === 300}
          onClick={() => zoomBy(25)}
        >
          <PlusIcon />
        </Button>
        <Button variant="ghost" size="sm" disabled={code} onClick={() => setPosition(FIT)}>
          <ScanIcon />
          {gt`Fit`}
        </Button>
        <Button variant="ghost" size="sm" aria-label={toggle} onClick={() => setCode(!code)}>
          {code ? <WorkflowIcon /> : <CodeIcon />}
          <span className="hidden sm:inline">{toggle}</span>
        </Button>
      </div>
      {code ? (
        <pre dir="ltr" className="m-0 flex-1 overflow-auto p-5 font-mono text-sm select-text">
          {source}
        </pre>
      ) : (
        <div
          className="min-h-0 flex-1 cursor-grab touch-none overflow-hidden p-4 select-none active:cursor-grabbing"
          onWheel={(event) => {
            if (event.deltaY !== 0 && !event.ctrlKey) zoomBy(event.deltaY < 0 ? 10 : -10);
          }}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              x: event.clientX - position.x,
              y: event.clientY - position.y,
            };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || start.id !== event.pointerId) return;
            setPosition({
              zoom: position.zoom,
              x: event.clientX - start.x,
              y: event.clientY - start.y,
            });
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onDoubleClick={() => setPosition(FIT)}
        >
          <img
            src={src}
            draggable={false}
            className="pointer-events-none size-full object-contain"
            alt={gt`Mermaid diagram`}
            style={{
              transform: `translate(${position.x}px,${position.y}px) scale(${position.zoom / 100})`,
            }}
          />
        </div>
      )}
    </div>
  );
}
