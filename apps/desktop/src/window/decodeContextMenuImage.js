(async (base64, maxBytes) => {
  const source = Uint8Array.fromBase64(base64);
  const bitmap = await createImageBitmap(new Blob([source]));
  try {
    if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width * bitmap.height > maxBytes / 4) {
      throw new Error("Image dimensions exceed the size limit");
    }
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image could not be decoded");
    context.drawImage(bitmap, 0, 0);
    const output = await canvas.convertToBlob({ type: "image/png" });
    if (output.size > maxBytes) throw new Error("PNG exceeded the size limit");
    return await output.arrayBuffer();
  } finally {
    bitmap.close();
  }
})("__base64__", __maxBytes__);
