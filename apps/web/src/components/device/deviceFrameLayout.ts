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
  const innerWidth = Math.max(0, availableWidth - bezel.margin * 2);
  const innerHeight = Math.max(0, height - bezel.margin * 2);
  if (innerWidth === 0 || innerHeight === 0) return { width: 0, height: 0 };
  const maxScreenWidth = innerWidth / bezel.widthScale;
  const maxScreenHeight = innerHeight / bezel.heightScale;
  const byHeight = { width: maxScreenHeight * aspect, height: maxScreenHeight };
  return byHeight.width <= maxScreenWidth
    ? byHeight
    : { width: maxScreenWidth, height: maxScreenWidth / aspect };
}
