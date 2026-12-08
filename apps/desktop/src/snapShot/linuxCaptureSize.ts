/** The size a Linux capture is shrunk to, or undefined when it already fits within 2560x1600. */
export function linuxCaptureTargetSize(size: {
  readonly width: number;
  readonly height: number;
}): { readonly width: number; readonly height: number } | undefined {
  const scale = Math.min(2_560 / size.width, 1_600 / size.height, 1);
  if (scale >= 1) return undefined;
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}
