import { useEffect, useEffectEvent, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { createDitherPlot, type DitherSeries } from "~/lib/ditherPlot";

interface PlotProps {
  readonly backdrop?: string;
  readonly series: readonly DitherSeries[];
  /** Names the data: a new one redraws. */
  readonly version: string;
}

/**
 * System colors a high-contrast theme keeps apart, for series that would otherwise all turn into
 * its text color. Pair a series and its legend through the same index.
 */
const FORCED_SERIES_COLORS = ["CanvasText", "Highlight", "LinkText", "GrayText", "VisitedText"];

export function forcedSeriesColor(index: number) {
  return FORCED_SERIES_COLORS[Math.max(0, index) % FORCED_SERIES_COLORS.length]!;
}

export function useForcedColors() {
  return useMediaQuery("(forced-colors: active)");
}

/**
 * Fills its positioned parent with the series, dithered or solid as the setting says. Under forced
 * colors it draws solid, in the system colors the series were given.
 */
export function UsageDitherPlot(props: PlotProps) {
  const forced = useForcedColors();
  const dither = useClientSettings((s) => s.usageDither) && !forced;
  return <Plot key={`${dither}:${forced}`} dither={dither} {...props} />;
}

function Plot({ series, version, dither, backdrop }: PlotProps & { readonly dither: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const plotRef = useRef<ReturnType<typeof createDitherPlot>>(null);
  const create = useEffectEvent((canvas: HTMLCanvasElement) =>
    createDitherPlot(canvas, { dither, ...(backdrop ? { backdrop } : {}) }),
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
    <div aria-hidden className="absolute inset-0 overflow-hidden forced-color-adjust-none">
      <canvas
        ref={canvasRef}
        className="absolute bottom-0 left-0 max-w-none [image-rendering:pixelated]"
      />
    </div>
  );
}
