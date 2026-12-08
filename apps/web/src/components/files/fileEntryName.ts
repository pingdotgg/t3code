export type EntryNameError = "empty" | "dot" | "separator" | "too_long";

export type EntryNameResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly error: EntryNameError };

/** A new entry is one path segment; nesting comes from creating folders first. */
export function validateEntryName(value: string): EntryNameResult {
  const name = value.trim();
  if (name.length === 0) return { ok: false, error: "empty" };
  if (name === "." || name === "..") return { ok: false, error: "dot" };
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return { ok: false, error: "separator" };
  }
  if (new TextEncoder().encode(name).byteLength > 255) return { ok: false, error: "too_long" };
  return { ok: true, name };
}
