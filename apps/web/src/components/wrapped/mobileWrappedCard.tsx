import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  GRAPHIC_INSET,
  buildGraphicCardScene,
  exportGraphicCardPng,
  type GraphicFrame,
} from "./graphicCard";
import { SANS, type CardLayout } from "./horizonCard";
import { useWrappedCopy } from "./wrappedCopy";
import { SceneSvg } from "./wrappedShared";

const subscribeToResize = (onChange: () => void) => {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
};

const readWidth = () => window.innerWidth;
const readHeight = () => window.innerHeight;

/** The share card alone, for an app that draws its own slides and controls around it. */
export function MobileWrappedCard({
  model,
  initialFrame,
  onExport,
}: {
  readonly model: WrappedStoryModel;
  readonly initialFrame: GraphicFrame;
  /** The PNG the app asked for, or null when it could not be drawn. */
  readonly onExport: (png: Blob | null) => void;
}) {
  const copy = useWrappedCopy();
  const [frame, setFrame] = useState(initialFrame);
  // Measured and fixed in place: Nitro's Android web view lays the document out zero pixels high, so
  // `vh` and percentage heights are 0 there and the body would clip the card.
  const pageWidth = useSyncExternalStore(subscribeToResize, readWidth);
  const pageHeight = useSyncExternalStore(subscribeToResize, readHeight);
  const layout: CardLayout = pageWidth > pageHeight ? "land" : "port";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the app around the page sends frame changes and export requests as message events
  useEffect(() => {
    const onMessage = (
      event: MessageEvent<{ readonly type?: string; readonly frame?: string }>,
    ) => {
      if (event.data?.type === "frame") {
        setFrame(event.data.frame === "light" ? "light" : "dark");
      } else if (event.data?.type === "export") {
        void exportGraphicCardPng(model, layout, frame, false, copy).then(onExport, () =>
          onExport(null),
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [model, layout, frame, copy, onExport]);

  const { width, height, pad, r } = GRAPHIC_INSET[layout];
  const cardWidth = Math.min(pageWidth, (pageHeight * width) / height);
  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: pageWidth,
        height: pageHeight,
        display: "grid",
        placeItems: "center",
      }}
    >
      <div
        style={{
          width: cardWidth,
          height: (cardWidth * height) / width,
          borderRadius: (cardWidth * (pad + r)) / width,
          overflow: "hidden",
          fontFamily: SANS,
          fontFeatureSettings: '"cv09" 1,"cv11" 1',
        }}
      >
        <SceneSvg
          scene={buildGraphicCardScene(model, layout, frame, false, copy)}
          id={`card-${layout}-${frame}`}
          label={copy.shareCard(model.year)}
        />
      </div>
    </div>
  );
}
