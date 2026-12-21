(async ({ payload, blobType, width, height, maxPixels }) => {
  const scale = Math.min(32 / width, 32 / height);
  const decodeWidth = Math.max(1, Math.round(width * scale));
  const decodeHeight = Math.max(1, Math.round(height * scale));
  const drawX = (32 - decodeWidth) / 2;
  const drawY = (32 - decodeHeight) / 2;
  try {
    const source = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([source], { type: blobType }), {
      resizeWidth: decodeWidth,
      resizeHeight: decodeHeight,
      resizeQuality: "high",
    });
    try {
      if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width * bitmap.height > maxPixels) {
        return null;
      }
      const canvas = new OffscreenCanvas(32, 32);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, drawX, drawY, decodeWidth, decodeHeight);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      const output = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const byte of output) binary += String.fromCharCode(byte);
      return "data:image/png;base64," + btoa(binary);
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
})(__options__);
