import { QrCode } from "@t3tools/shared/qrCode";

const ERROR_CORRECTION_LEVELS = {
  L: QrCode.Ecc.LOW,
  M: QrCode.Ecc.MEDIUM,
  Q: QrCode.Ecc.QUARTILE,
  H: QrCode.Ecc.HIGH,
} as const;

export type QrCodeLevel = keyof typeof ERROR_CORRECTION_LEVELS;

/** SVG path data for the dark modules of `value`'s QR code, in a square `size` units wide. */
export function qrCodePath(
  value: string,
  level: QrCodeLevel,
  marginSize: number,
): { readonly path: string; readonly size: number } {
  const qrCode = QrCode.encodeText(value, ERROR_CORRECTION_LEVELS[level]);
  const commands: Array<string> = [];

  for (let y = 0; y < qrCode.size; y += 1) {
    let runStart = -1;

    for (let x = 0; x <= qrCode.size; x += 1) {
      const isDark = x < qrCode.size && qrCode.getModule(x, y);

      if (isDark) {
        if (runStart === -1) {
          runStart = x;
        }
        continue;
      }

      if (runStart === -1) {
        continue;
      }

      commands.push(
        `M${runStart + marginSize} ${y + marginSize}h${x - runStart}v1H${runStart + marginSize}z`,
      );
      runStart = -1;
    }
  }

  return { path: commands.join(""), size: qrCode.size + marginSize * 2 };
}
