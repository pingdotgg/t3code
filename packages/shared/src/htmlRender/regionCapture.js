// Extends Point & Comment by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
// A sandboxed document can rasterize its own markup. Only pixels cross back to the host.
import { FILE_PREVIEW_CAPTURE_METHOD } from "./protocol.ts";

async function capture({ x, y, width, height, scale }) {
  if (
    ![x, y, width, height, scale].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0 ||
    scale > 2 ||
    Math.max(width, height) * scale > 1441
  )
    return null;
  if (document.getElementsByTagName("*").length > 10000) return null;
  const root = document.documentElement.cloneNode(true);
  for (const node of root.querySelectorAll("script,iframe,object,embed,link")) node.remove();
  const content = new XMLSerializer().serializeToString(root);
  if (content.length > 4000000) return null;
  const image = new Image();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width * scale)}" height="${Math.ceil(height * scale)}" viewBox="${scrollX + x} ${scrollY + y} ${width} ${height}"><foreignObject width="${innerWidth}" height="${Math.max(innerHeight, document.documentElement.scrollHeight)}">${content}</foreignObject></svg>`;
  image.src = "data:image/svg+xml," + encodeURIComponent(svg);
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d");
  context.fillStyle = "Canvas";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0);
  return createImageBitmap(canvas);
}

export function listenForRegionCapture() {
  window.addEventListener("message", async ({ source, data, ports }) => {
    if (source !== window.parent || data?.method !== FILE_PREVIEW_CAPTURE_METHOD || !ports[0])
      return;
    try {
      const bitmap = await capture(data.params);
      ports[0].postMessage(bitmap, bitmap ? [bitmap] : []);
    } catch {
      ports[0].postMessage(null, []);
    }
  });
}
