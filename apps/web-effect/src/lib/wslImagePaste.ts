/**
 * apps/web's wslImagePasteReader: under WSLg, Chromium hands a Windows screenshot paste over as an
 * empty text paste. The desktop app then reads the image from the native Ctrl+V it saw.
 */
export const wslImagePasteReader = (
  data: Pick<DataTransfer, "files" | "types" | "getData">,
  trusted: boolean,
) => {
  const read = typeof window === "undefined" ? undefined : window.desktopBridge?.takeWslImagePaste;
  return read &&
    trusted &&
    data.files.length === 0 &&
    Array.from(data.types).every((type) => type === "text/plain") &&
    data.getData("text/plain") === ""
    ? read
    : undefined;
};

export const wslPastedImage = (png: Uint8Array) =>
  new File([Uint8Array.from(png)], "image.png", { type: "image/png" });
