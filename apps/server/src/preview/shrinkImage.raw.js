// oxlint-disable-next-line no-unused-vars -- Chrome calls this function via Runtime.callFunctionOn.
async function shrinkImage(encoded, mimeType, width, height, quality) {
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  // Namespaced, as an XML document's createElement makes a plain element with no getContext.
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const prefix = "data:" + mimeType + ";base64,";
  const url =
    quality === undefined ? canvas.toDataURL(mimeType) : canvas.toDataURL(mimeType, quality);
  return url.slice(prefix.length);
}
