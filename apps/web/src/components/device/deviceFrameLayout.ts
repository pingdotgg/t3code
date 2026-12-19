interface DeviceBezelLayoutPadding {
  /** Ratio of outer bezel width to live screen width in the current orientation. */
  readonly widthScale: number;
  /** Ratio of outer bezel height to live screen height in the current orientation. */
  readonly heightScale: number;
  /** Outer breathing room around the chassis on each side, in CSS pixels. */
  readonly margin: number;
}

export function fitDeviceFrame(
  aspect: number,
  width: number,
  height: number,
  rightInset: number,
  bezel?: DeviceBezelLayoutPadding,
) {
  const availableWidth = Math.max(0, width - rightInset);
  if (availableWidth === 0 || height === 0) return { width: 0, height: 0 };
  if (!bezel) {
    const byHeight = { width: height * aspect, height };
    return byHeight.width <= availableWidth
      ? byHeight
      : { width: availableWidth, height: availableWidth / aspect };
  }
  // Shrink outer margin proportionally in tiny hosts so bezel padding never collapses the stream to 0.
  const marginX = Math.min(bezel.margin, availableWidth / 6);
  const marginY = Math.min(bezel.margin, height / 6);
  const maxScreenWidth = (availableWidth - marginX * 2) / bezel.widthScale;
  const maxScreenHeight = (height - marginY * 2) / bezel.heightScale;
  const byHeight = { width: maxScreenHeight * aspect, height: maxScreenHeight };
  return byHeight.width <= maxScreenWidth
    ? byHeight
    : { width: maxScreenWidth, height: maxScreenWidth / aspect };
}
