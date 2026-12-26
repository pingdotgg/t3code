import type * as Html from "effect/ui/html/Html";
import { QrCode as QrEncoder } from "@t3tools/shared/qrCode";

// apps/web/src/components/ui/qr-code.tsx: one SVG path of dark-module runs, drawn as an <img>
// from a data URL so the view stays a plain element.

const LEVELS = {
  L: QrEncoder.Ecc.LOW,
  M: QrEncoder.Ecc.MEDIUM,
  Q: QrEncoder.Ecc.QUARTILE,
  H: QrEncoder.Ecc.HIGH,
} as const;

export type QrCodeLevel = keyof typeof LEVELS;

/** The SVG markup for `value`, for callers that need the image elsewhere (downloads, canvas). */
export const qrCodeSvg = (
  value: string,
  options: {
    readonly level?: QrCodeLevel | undefined;
    readonly marginSize?: number | undefined;
    readonly foregroundColor?: string | undefined;
    readonly backgroundColor?: string | undefined;
  } = {},
): string => {
  const code = QrEncoder.encodeText(value, LEVELS[options.level ?? "L"]);
  const margin = options.marginSize ?? 0;
  const commands: Array<string> = [];
  for (let y = 0; y < code.size; y += 1) {
    let runStart = -1;
    for (let x = 0; x <= code.size; x += 1) {
      if (x < code.size && code.getModule(x, y)) {
        if (runStart === -1) runStart = x;
        continue;
      }
      if (runStart === -1) continue;
      commands.push(`M${runStart + margin} ${y + margin}h${x - runStart}v1H${runStart + margin}z`);
      runStart = -1;
    }
  }
  const extent = code.size + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${extent} ${extent}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${options.backgroundColor ?? "#fff"}"/><path fill="${options.foregroundColor ?? "#000"}" d="${commands.join("")}"/></svg>`;
};

/** A QR code image. `title` is its accessible name, such as "Pairing QR code". */
export const QrCode = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    readonly title: string;
    readonly size?: number | undefined;
    readonly level?: QrCodeLevel | undefined;
    readonly marginSize?: number | undefined;
    readonly foregroundColor?: string | undefined;
    readonly backgroundColor?: string | undefined;
  },
) =>
  h.img
    .attr("data-slot", "qr-code")
    // Broadcast mode hides it: a pairing QR code works for whoever scans it off a stream.
    .attr("data-broadcast-private", "")
    .attr("alt", options.title)
    .attr("width", String(options.size ?? 128))
    .attr("height", String(options.size ?? 128))
    .attr("src", `data:image/svg+xml,${encodeURIComponent(qrCodeSvg(options.value, options))}`)
    .class("block rounded-md [image-rendering:pixelated]");
