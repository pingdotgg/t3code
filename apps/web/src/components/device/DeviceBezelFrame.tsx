import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import type { DeviceBezelSpec } from "./deviceBezel";

function chassisRotationDegrees(
  orientation: DeviceScreenSize["orientation"] | undefined,
  landscape: boolean,
): number {
  switch (orientation) {
    case "landscape_left":
      return 90;
    case "landscape_right":
      return -90;
    case "portrait_upside_down":
      return 180;
    case "portrait":
      return 0;
    default:
      return landscape ? -90 : 0;
  }
}

export function DeviceBezelFrame(props: {
  readonly spec: DeviceBezelSpec;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly orientation: DeviceScreenSize["orientation"] | undefined;
  readonly enabled: boolean;
  readonly hidden?: boolean;
  readonly children: ReactNode;
}) {
  const { spec, screenWidth, screenHeight, orientation, enabled, hidden, children } = props;
  const active = enabled && !hidden && screenWidth > 0 && screenHeight > 0;
  const landscape = screenWidth > screenHeight;
  const portraitW = Math.min(screenWidth, screenHeight);
  const portraitH = Math.max(screenWidth, screenHeight);
  const chassisDeg = chassisRotationDegrees(orientation, landscape);
  // Overlap the screen by 1px on each side so the bezel's anti-aliased inner edge
  // composites over the live framebuffer rather than exposing a hairline panel seam.
  const overlap = 1;
  const innerW = Math.max(1, portraitW - overlap * 2);
  const innerH = Math.max(1, portraitH - overlap * 2);

  return (
    <div
      data-device-bezel={enabled ? spec.id : undefined}
      className={cn("relative", hidden && "invisible pointer-events-none")}
      style={{ width: screenWidth, height: screenHeight }}
    >
      {children}
      {active ? (
        <div
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-1/2 z-[2] select-none"
          style={{
            width: portraitW,
            height: portraitH,
            transform: `translate(-50%, -50%) rotate(${chassisDeg}deg)`,
          }}
        >
          <img
            src={spec.imageUrl}
            alt=""
            draggable={false}
            className="pointer-events-none absolute max-w-none select-none"
            style={{
              left: overlap - spec.left * innerW,
              top: overlap - spec.top * innerH,
              width: (1 + spec.left + spec.right) * innerW,
              height: (1 + spec.top + spec.bottom) * innerH,
              filter: "drop-shadow(0 16px 28px rgba(0, 0, 0, 0.32))",
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
