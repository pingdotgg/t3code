interface DeviceBezelLayoutPadding {
  /** Total horizontal bezel + button padding as a ratio of the screen's short edge. */
  readonly horizontalRatio: number;
  /** Total vertical bezel + button padding as a ratio of the screen's short edge. */
  readonly verticalRatio: number;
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
  const landscape = aspect > 1;
  const widthFactor = landscape ? aspect + bezel.horizontalRatio : 1 + bezel.horizontalRatio;
  const heightFactor = landscape ? 1 + bezel.verticalRatio : 1 / aspect + bezel.verticalRatio;
  const shortEdge = Math.min(innerWidth / widthFactor, innerHeight / heightFactor);
  if (shortEdge <= 0) return { width: 0, height: 0 };
  return landscape
    ? { width: shortEdge * aspect, height: shortEdge }
    : { width: shortEdge, height: shortEdge / aspect };
}
