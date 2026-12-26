import { useEffect, useEffectEvent, useRef } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { createDitherPlot, type DitherSeries } from "~/lib/ditherPlot";

interface PlotProps {
  readonly series: readonly DitherSeries[];
  /** Names the data: a new one redraws. */
  readonly version: string;
}

/** Fills its positioned parent with the series, dithered or solid as the setting says. */
export function UsageDitherPlot(props: PlotProps) {
  const dither = useClientSettings((s) => s.usageDither);
  return <Plot key={String(dither)} dither={dither} {...props} />;
}

function Plot({ series, version, dither }: PlotProps & { readonly dither: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const plotRef = useRef<ReturnType<typeof createDitherPlot>>(null);
  const create = useEffectEvent((canvas: HTMLCanvasElement) =>
    createDitherPlot(canvas, { dither }),
  );
  const update = useEffectEvent((next: string) => plotRef.current?.setSeries(series, next));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the canvas renderer's frames and observers until unmount
  useEffect(() => {
    if (!canvasRef.current) return;
    const plot = create(canvasRef.current);
    plotRef.current = plot;
    return () => plot.destroy();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the series to the canvas renderer, which animates from what it last drew
  useEffect(() => {
    update(version);
  }, [version]);

  return (
    <div aria-hidden className="absolute inset-0 overflow-hidden">
      <canvas
        ref={canvasRef}
        className="absolute bottom-0 left-0 max-w-none [image-rendering:pixelated]"
      />
    </div>
  );
}
