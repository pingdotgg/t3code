const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const IMAGE_MAX_LENGTH = 4 * 1024 * 1024;

export function notebookRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Jupyter saves text as one string or as a list of its lines. */
export function joinNotebookText(value: unknown): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.filter((part) => typeof part === "string").join("") : "";
}

/** The first picture in a Jupyter MIME bundle that `fits`, as a data URL. */
export function notebookImage(
  bundle: Record<string, unknown>,
  fits: (base64: string) => boolean,
  onTooLarge?: () => never,
): string | undefined {
  for (const mime of IMAGE_TYPES) {
    const saved = joinNotebookText(bundle[mime]);
    if (saved.length > IMAGE_MAX_LENGTH) {
      onTooLarge?.();
      continue;
    }
    const base64 = saved.replaceAll(/\s/g, "");
    if (base64 && fits(base64)) return `data:${mime};base64,${base64}`;
  }
  return undefined;
}

/**
 * The pictures pasted into a Markdown cell, by name. Jupyter saves them with the cell, which shows
 * one as ![alt](attachment:name). A picture that cannot be drawn is left out.
 */
export function notebookAttachedImages(
  attachments: unknown,
  fits: (base64: string) => boolean,
): ReadonlyMap<string, string> | undefined {
  const images = new Map<string, string>();
  for (const [name, bundle] of Object.entries(notebookRecord(attachments))) {
    const image = notebookImage(notebookRecord(bundle), fits);
    if (image) images.set(name, image);
  }
  return images.size > 0 ? images : undefined;
}
