import type { PageBox } from "@t3tools/client-runtime/preview/canvas-page-bridge";

interface Point {
  x: number;
  y: number;
}

/** A separate handle leaves the page and the note free to scroll. */
export function moveCanvasCard(handle: HTMLButtonElement, card: HTMLElement, offset: Point) {
  let start: Point | null = null;
  const place = (x: number, y: number) => {
    offset.x = Math.max(-card.offsetLeft, x);
    offset.y = Math.max(-card.offsetTop, y);
    card.style.transform = "translate(" + offset.x + "px," + offset.y + "px)";
  };
  handle.style.touchAction = "none";
  handle.style.cursor = "grab";
  handle.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    start = { x: event.clientX - offset.x, y: event.clientY - offset.y };
  };
  handle.onpointermove = (event) => {
    if (start && handle.hasPointerCapture(event.pointerId))
      place(event.clientX - start.x, event.clientY - start.y);
  };
  handle.onlostpointercapture = () => {
    start = null;
  };
  handle.onkeydown = (event) => {
    const step = event.shiftKey ? 64 : 16;
    const dx = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
    const dy = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    place(offset.x + dx, offset.y + dy);
  };
  place(offset.x, offset.y);
  return () => place(0, 0);
}

/** Both taps and rectangles use page fractions, independent of device scale. */
export function canvasTargetGesture(
  layer: HTMLElement,
  marker: HTMLElement,
  select: (x: number, y: number, area?: PageBox) => void,
) {
  let drag: { origin: Point; bounds: DOMRect; id: number } | null = null;
  const fraction = (n: number) => Math.min(1, Math.max(0, n));
  const point = (event: MouseEvent, bounds: DOMRect) => ({
    x: fraction((event.clientX - bounds.left) / bounds.width),
    y: fraction((event.clientY - bounds.top) / bounds.height),
  });
  const draw = (event: PointerEvent, finish: boolean) => {
    if (!drag || drag.id !== event.pointerId) return;
    const { origin, bounds } = drag;
    const end = point(event, bounds);
    const area = {
      x: Math.min(end.x, origin.x),
      y: Math.min(end.y, origin.y),
      w: Math.abs(end.x - origin.x),
      h: Math.abs(end.y - origin.y),
    };
    if (area.w * bounds.width < 6 || area.h * bounds.height < 6) {
      marker.style.display = "none";
      return;
    }
    Object.assign(marker.style, {
      display: "block",
      left: area.x * 100 + "%",
      top: area.y * 100 + "%",
      width: area.w * 100 + "%",
      height: area.h * 100 + "%",
      transform: "none",
      borderRadius: "3px",
      background: "#166fff33",
      borderColor: "#166fff",
    });
    if (finish) select(area.x + area.w / 2, area.y + area.h / 2, area);
  };
  layer.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const bounds = layer.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    layer.setPointerCapture(event.pointerId);
    drag = { origin: point(event, bounds), bounds, id: event.pointerId };
    marker.style.display = "none";
  };
  layer.onpointermove = (event) => draw(event, false);
  layer.onpointerup = (event) => {
    if (event.pointerId !== drag?.id) return;
    draw(event, true);
    drag = null;
  };
  layer.onlostpointercapture = () => {
    if (drag) marker.style.display = "none";
    drag = null;
  };
  layer.onclick = (event) => {
    if (marker.style.display === "block" && marker.style.transform === "none") return;
    const bounds = layer.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const { x, y } = point(event, bounds);
    Object.assign(marker.style, {
      left: x * 100 + "%",
      top: y * 100 + "%",
      display: "block",
      width: "16px",
      height: "16px",
      transform: "translate(-50%,-50%)",
      borderRadius: "50%",
      background: "#166fff",
      borderColor: "white",
    });
    select(x, y);
  };
}
