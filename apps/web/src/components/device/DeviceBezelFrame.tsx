import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "~/lib/utils";
import {
  bezelButtonProtrusion,
  type DeviceBezelButton,
  type DeviceBezelFinish,
  type DeviceBezelSpec,
} from "./deviceBezel";

interface FinishPalette {
  readonly frameBackground: string;
  readonly buttonBackground: string;
  readonly recessedButtonBackground: string;
  readonly outerBorder: string;
  readonly highlight: string;
  readonly antennaColor: string;
  readonly homeRing: string;
}

const FINISH_PALETTES: Record<DeviceBezelFinish, FinishPalette> = {
  "natural-titanium": {
    frameBackground:
      "linear-gradient(145deg, #cbc5bb 0%, #99938a 26%, #bdb7ad 52%, #7f7a71 78%, #b6b0a6 100%)",
    buttonBackground: "linear-gradient(180deg, #cbc6bc 0%, #8f8980 55%, #b5afa5 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #5c5953 0%, #3d3b37 100%)",
    outerBorder: "rgba(56, 53, 48, 0.72)",
    highlight: "rgba(255, 252, 246, 0.34)",
    antennaColor: "rgba(62, 58, 52, 0.45)",
    homeRing: "rgba(186, 180, 170, 0.55)",
  },
  "dark-titanium": {
    frameBackground:
      "linear-gradient(145deg, #575960 0%, #2f3137 28%, #4b4d54 54%, #25272c 78%, #44464d 100%)",
    buttonBackground: "linear-gradient(180deg, #5c5e66 0%, #2e3036 55%, #494b52 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #27282d 0%, #17181c 100%)",
    outerBorder: "rgba(18, 19, 23, 0.86)",
    highlight: "rgba(255, 255, 255, 0.16)",
    antennaColor: "rgba(15, 16, 20, 0.55)",
    homeRing: "rgba(116, 120, 130, 0.45)",
  },
  "polished-titanium": {
    frameBackground:
      "linear-gradient(145deg, #e7e9ed 0%, #adb2b9 24%, #dcdfe4 50%, #9297a0 76%, #d5d8de 100%)",
    buttonBackground: "linear-gradient(180deg, #eaecf0 0%, #9da2aa 55%, #cfd3d9 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #747880 0%, #4b4e55 100%)",
    outerBorder: "rgba(74, 78, 86, 0.6)",
    highlight: "rgba(255, 255, 255, 0.55)",
    antennaColor: "rgba(96, 100, 108, 0.42)",
    homeRing: "rgba(205, 209, 216, 0.6)",
  },
  "silver-aluminum": {
    frameBackground:
      "linear-gradient(145deg, #dddfe4 0%, #b3b8c0 28%, #d2d5dc 55%, #a1a6af 80%, #cacdd5 100%)",
    buttonBackground: "linear-gradient(180deg, #dfe2e7 0%, #a5aab2 55%, #c9cdd4 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #686c74 0%, #484b52 100%)",
    outerBorder: "rgba(82, 86, 94, 0.62)",
    highlight: "rgba(255, 255, 255, 0.48)",
    antennaColor: "rgba(102, 106, 114, 0.36)",
    homeRing: "rgba(196, 200, 208, 0.55)",
  },
  "midnight-aluminum": {
    frameBackground:
      "linear-gradient(145deg, #434a58 0%, #242933 28%, #39404d 54%, #1d212a 80%, #333946 100%)",
    buttonBackground: "linear-gradient(180deg, #464e5c 0%, #232832 55%, #373d4a 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #21252e 0%, #14171d 100%)",
    outerBorder: "rgba(14, 17, 23, 0.86)",
    highlight: "rgba(215, 228, 255, 0.16)",
    antennaColor: "rgba(12, 14, 19, 0.52)",
    homeRing: "rgba(116, 126, 144, 0.42)",
  },
  "stainless-dark": {
    frameBackground:
      "linear-gradient(145deg, #5c5f67 0%, #26282e 25%, #51545c 50%, #1e2025 76%, #454850 100%)",
    buttonBackground: "linear-gradient(180deg, #63666f 0%, #27292f 55%, #4b4e56 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #27292f 0%, #15171b 100%)",
    outerBorder: "rgba(14, 15, 19, 0.88)",
    highlight: "rgba(255, 255, 255, 0.24)",
    antennaColor: "rgba(15, 16, 20, 0.55)",
    homeRing: "rgba(130, 134, 144, 0.48)",
  },
  "graphite-aluminum": {
    frameBackground:
      "linear-gradient(145deg, #5d6169 0%, #373b42 28%, #50545c 55%, #2d3037 80%, #484c54 100%)",
    buttonBackground: "linear-gradient(180deg, #61656d 0%, #363a41 55%, #4d5159 100%)",
    recessedButtonBackground: "linear-gradient(180deg, #2d3037 0%, #1e2025 100%)",
    outerBorder: "rgba(24, 26, 30, 0.84)",
    highlight: "rgba(255, 255, 255, 0.18)",
    antennaColor: "rgba(20, 22, 26, 0.45)",
    homeRing: "rgba(130, 135, 145, 0.45)",
  },
};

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
  const shortEdge = Math.min(screenWidth, screenHeight);
  const longEdge = Math.max(screenWidth, screenHeight);
  const portraitW = shortEdge;
  const portraitH = longEdge;

  const bezelTop = spec.bezelTop * shortEdge;
  const bezelBottom = spec.bezelBottom * shortEdge;
  const bezelSide = spec.bezelSide * shortEdge;
  const frameWidth = Math.max(1.5, spec.frameWidth * shortEdge);
  const screenRadius = spec.screenRadius * shortEdge;
  const buttonProtrusion = Math.max(1.5, bezelButtonProtrusion(spec) * shortEdge);

  const faceW = portraitW + bezelSide * 2;
  const faceH = portraitH + bezelTop + bezelBottom;
  const outerW = faceW + frameWidth * 2;
  const outerH = faceH + frameWidth * 2;

  const faceRadius = Math.min(
    faceW / 2,
    faceH / 2,
    screenRadius > 0 ? screenRadius + bezelSide : Math.max(bezelSide * 1.15, shortEdge * 0.08),
  );
  const outerRadius = Math.min(outerW / 2, outerH / 2, faceRadius + frameWidth);
  const chassisDeg = chassisRotationDegrees(orientation, landscape);
  const palette = FINISH_PALETTES[spec.finish];

  // Shift the rotated chassis if top and bottom bezels differ so the screen stays aligned.
  const screenCenterOffsetY = (bezelBottom - bezelTop) / 2;
  const chassisTransform =
    screenCenterOffsetY !== 0
      ? `translate(-50%, -50%) rotate(${chassisDeg}deg) translateY(${screenCenterOffsetY}px)`
      : `translate(-50%, -50%) rotate(${chassisDeg}deg)`;

  return (
    <div
      data-device-bezel={enabled ? spec.id : undefined}
      className={cn("relative", hidden && "invisible pointer-events-none")}
      style={{ width: screenWidth, height: screenHeight }}
    >
      {active ? (
        <div
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-1/2 select-none"
          style={{
            width: outerW,
            height: outerH,
            transform: chassisTransform,
          }}
        >
          <div
            className="absolute inset-0"
            style={{
              borderRadius: outerRadius,
              background: palette.frameBackground,
              boxShadow: [
                `0 0 0 1px ${palette.outerBorder}`,
                `inset 0 0 0 1px ${palette.highlight}`,
                "0 20px 46px -14px rgba(0, 0, 0, 0.44)",
                "0 6px 16px -4px rgba(0, 0, 0, 0.24)",
              ].join(", "),
            }}
          />

          {spec.antennaBands ? (
            <AntennaBands
              outerW={outerW}
              outerH={outerH}
              frameWidth={frameWidth}
              color={palette.antennaColor}
            />
          ) : null}

          {spec.buttons.map((button) => (
            <HardwareButton
              key={`${button.edge}-${button.start}-${button.length}`}
              button={button}
              outerW={outerW}
              outerH={outerH}
              protrusion={buttonProtrusion}
              palette={palette}
            />
          ))}

          <div
            className="absolute bg-black"
            style={{
              inset: frameWidth,
              borderRadius: faceRadius,
              boxShadow:
                "inset 0 0 0 1px rgba(255, 255, 255, 0.06), 0 0 0 0.75px rgba(0, 0, 0, 0.75)",
            }}
          />

          <BezelHardwareDetails
            spec={spec}
            shortEdge={shortEdge}
            frameWidth={frameWidth}
            bezelTop={bezelTop}
            bezelBottom={bezelBottom}
            bezelSide={bezelSide}
            palette={palette}
          />
        </div>
      ) : null}

      {children}

      {active &&
      (spec.cutout === "dynamic-island" ||
        spec.cutout === "notch-narrow" ||
        spec.cutout === "notch-wide" ||
        spec.cutout === "punch-hole") ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[2] overflow-hidden select-none"
          style={{ borderRadius: screenRadius }}
        >
          <div
            className="absolute top-1/2 left-1/2"
            style={{
              width: portraitW,
              height: portraitH,
              transform: `translate(-50%, -50%) rotate(${chassisDeg}deg)`,
            }}
          >
            <ScreenCutout spec={spec} shortEdge={shortEdge} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AntennaBands(props: {
  readonly outerW: number;
  readonly outerH: number;
  readonly frameWidth: number;
  readonly color: string;
}) {
  const thickness = Math.max(1.5, props.frameWidth * 0.48);
  const topOffset = props.outerH * 0.1;
  const bottomOffset = props.outerH * 0.1;
  return (
    <>
      <div
        className="absolute left-0"
        style={{
          top: topOffset,
          width: props.frameWidth,
          height: thickness,
          backgroundColor: props.color,
        }}
      />
      <div
        className="absolute right-0"
        style={{
          top: topOffset,
          width: props.frameWidth,
          height: thickness,
          backgroundColor: props.color,
        }}
      />
      <div
        className="absolute left-0"
        style={{
          bottom: bottomOffset,
          width: props.frameWidth,
          height: thickness,
          backgroundColor: props.color,
        }}
      />
      <div
        className="absolute right-0"
        style={{
          bottom: bottomOffset,
          width: props.frameWidth,
          height: thickness,
          backgroundColor: props.color,
        }}
      />
      <div
        className="absolute top-0"
        style={{
          right: props.outerW * 0.16,
          width: thickness,
          height: props.frameWidth,
          backgroundColor: props.color,
        }}
      />
      <div
        className="absolute bottom-0"
        style={{
          left: props.outerW * 0.16,
          width: thickness,
          height: props.frameWidth,
          backgroundColor: props.color,
        }}
      />
    </>
  );
}

function HardwareButton(props: {
  readonly button: DeviceBezelButton;
  readonly outerW: number;
  readonly outerH: number;
  readonly protrusion: number;
  readonly palette: FinishPalette;
}) {
  const { button, outerW, outerH, protrusion, palette } = props;
  const depth = button.recessed ? Math.max(1, protrusion * 0.45) : protrusion;
  const background = button.recessed ? palette.recessedButtonBackground : palette.buttonBackground;
  const commonStyle: CSSProperties = {
    background,
    boxShadow: `0 0 0 0.75px ${palette.outerBorder}`,
  };

  if (button.edge === "top") {
    return (
      <div
        className="absolute"
        style={{
          ...commonStyle,
          top: -depth,
          left: outerW * button.start,
          width: outerW * button.length,
          height: depth + 1,
          borderRadius: `${depth}px ${depth}px 0 0`,
        }}
      />
    );
  }

  const isLeft = button.edge === "left";
  return (
    <div
      className="absolute"
      style={{
        ...commonStyle,
        top: outerH * button.start,
        left: isLeft ? -depth : undefined,
        right: isLeft ? undefined : -depth,
        width: depth + 1,
        height: outerH * button.length,
        borderRadius: isLeft ? `${depth}px 0 0 ${depth}px` : `0 ${depth}px ${depth}px 0`,
      }}
    />
  );
}

function CameraLensDot(props: { readonly size: number; readonly className?: string }) {
  return (
    <div
      className={cn("rounded-full", props.className)}
      style={{
        width: props.size,
        height: props.size,
        background:
          "radial-gradient(circle at 35% 35%, #2f436b 0%, #10192b 45%, #06080d 76%, #192130 100%)",
        boxShadow: "inset 0 0 0 0.75px rgba(255, 255, 255, 0.1)",
      }}
    />
  );
}

function BezelHardwareDetails(props: {
  readonly spec: DeviceBezelSpec;
  readonly shortEdge: number;
  readonly frameWidth: number;
  readonly bezelTop: number;
  readonly bezelBottom: number;
  readonly bezelSide: number;
  readonly palette: FinishPalette;
}) {
  const { spec, shortEdge, frameWidth, bezelTop, bezelBottom, bezelSide, palette } = props;

  if (
    spec.cutout === "dynamic-island" ||
    spec.cutout === "notch-narrow" ||
    spec.cutout === "notch-wide"
  ) {
    const speakerW = shortEdge * 0.16;
    const speakerH = Math.max(1.5, Math.min(3, bezelTop * 0.24));
    return (
      <div
        className="absolute left-1/2 -translate-x-1/2 rounded-full bg-white/12"
        style={{
          top: frameWidth + Math.max(1, (bezelTop - speakerH) * 0.42),
          width: speakerW,
          height: speakerH,
          boxShadow: "inset 0 0.5px 0 rgba(255, 255, 255, 0.08)",
        }}
      />
    );
  }

  if (spec.cutout === "bezel-camera-top") {
    const lensSize = Math.max(3, Math.min(8, bezelTop * 0.34));
    return (
      <div
        className="absolute left-1/2 -translate-x-1/2"
        style={{ top: frameWidth + (bezelTop - lensSize) / 2 }}
      >
        <CameraLensDot size={lensSize} />
      </div>
    );
  }

  if (spec.cutout === "bezel-camera-landscape") {
    const lensSize = Math.max(3, Math.min(8, bezelSide * 0.34));
    return (
      <div
        className="absolute top-1/2 -translate-y-1/2"
        style={{ right: frameWidth + (bezelSide - lensSize) / 2 }}
      >
        <CameraLensDot size={lensSize} />
      </div>
    );
  }

  if (spec.cutout === "classic-home") {
    const isPhone = spec.id === "iphone-se";
    const homeSize = Math.max(14, bezelBottom * (isPhone ? 0.58 : 0.48));
    const lensSize = Math.max(3.5, Math.min(8, bezelTop * (isPhone ? 0.14 : 0.16)));
    const speakerW = shortEdge * 0.15;
    const speakerH = Math.max(2, bezelTop * 0.065);
    return (
      <>
        {isPhone ? (
          <div
            className="absolute left-1/2 flex -translate-x-1/2 flex-col items-center"
            style={{
              top: frameWidth + bezelTop * 0.25,
              gap: Math.max(3, bezelTop * 0.11),
            }}
          >
            <div
              className="rounded-full bg-white/10"
              style={{ width: lensSize * 0.72, height: lensSize * 0.72 }}
            />
            <div className="relative flex items-center justify-center">
              <div className="absolute" style={{ left: -(lensSize * 1.9 + speakerW * 0.25) }}>
                <CameraLensDot size={lensSize} />
              </div>
              <div
                className="rounded-full bg-white/12"
                style={{
                  width: speakerW,
                  height: speakerH,
                  boxShadow: "inset 0 0.5px 0 rgba(255, 255, 255, 0.08)",
                }}
              />
            </div>
          </div>
        ) : (
          <div
            className="absolute left-1/2 -translate-x-1/2"
            style={{ top: frameWidth + (bezelTop - lensSize) / 2 }}
          >
            <CameraLensDot size={lensSize} />
          </div>
        )}
        <div
          className="absolute left-1/2 -translate-x-1/2 rounded-full bg-black"
          style={{
            bottom: frameWidth + (bezelBottom - homeSize) / 2,
            width: homeSize,
            height: homeSize,
            boxShadow: `inset 0 0 0 ${Math.max(1.25, homeSize * 0.065)}px ${palette.homeRing}, inset 0 1px 2px rgba(0, 0, 0, 0.85)`,
          }}
        />
      </>
    );
  }

  return null;
}

function ScreenCutout(props: { readonly spec: DeviceBezelSpec; readonly shortEdge: number }) {
  const { spec, shortEdge } = props;

  if (spec.cutout === "dynamic-island") {
    const width = shortEdge * 0.295;
    const height = shortEdge * 0.082;
    const top = shortEdge * 0.028;
    const lensSize = Math.max(3, height * 0.44);
    return (
      <div
        className="absolute left-1/2 flex -translate-x-1/2 items-center justify-end rounded-full bg-black"
        style={{
          top,
          width,
          height,
          paddingRight: height * 0.28,
          boxShadow: "inset 0 0 0 0.75px rgba(255, 255, 255, 0.06)",
        }}
      >
        <CameraLensDot size={lensSize} />
      </div>
    );
  }

  if (spec.cutout === "notch-narrow" || spec.cutout === "notch-wide") {
    const narrow = spec.cutout === "notch-narrow";
    const width = shortEdge * (narrow ? 0.44 : 0.54);
    const height = shortEdge * (narrow ? 0.082 : 0.078);
    const lensSize = Math.max(3, height * 0.36);
    return (
      <div className="absolute top-0 left-1/2 -translate-x-1/2" style={{ width, height }}>
        <svg
          viewBox="0 0 200 36"
          preserveAspectRatio="none"
          className="block size-full text-black"
          aria-hidden="true"
        >
          <path
            d="M 0 0 H 200 C 190 0 186 4 184 14 C 181 28 173 36 158 36 H 42 C 27 36 19 28 16 14 C 14 4 10 0 0 0 Z"
            fill="currentColor"
          />
        </svg>
        <div className="absolute top-1/2 -translate-y-1/2" style={{ right: width * 0.24 }}>
          <CameraLensDot size={lensSize} />
        </div>
      </div>
    );
  }

  if (spec.cutout === "punch-hole") {
    const size = Math.max(4, shortEdge * 0.044);
    const top = shortEdge * 0.026;
    return (
      <div
        className="absolute left-1/2 flex -translate-x-1/2 items-center justify-center rounded-full bg-black"
        style={{
          top,
          width: size,
          height: size,
        }}
      >
        <CameraLensDot size={size * 0.58} />
      </div>
    );
  }

  return null;
}
