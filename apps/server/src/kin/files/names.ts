// A name is one path part, checked before it is ever joined onto a disk path. Names that differ
// only in case or composition are one name in a folder, so no disk can fold two files into one.

/** A file Kin is still writing sits beside its target under this prefix, until it is renamed in. */
export const TEMP_PREFIX = ".kin-";
const NAME_BYTES = 255;
/** One folder per path part is plenty for a company's files; deeper is refused. */
export const MAX_DEPTH = 32;
/** The longest chain of rows from the top of the tree to an item: the top and MAX_DEPTH more. */
export const MAX_CHAIN = MAX_DEPTH + 1;

export type NameRefusal = { readonly refused: string };

export const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().normalize("NFKC");

/** The name as stored (composed), or why it can't be one. */
export const checkName = (raw: string): string | NameRefusal => {
  const name = raw.normalize("NFC");
  if (name.length === 0 || name.trim() !== name)
    return { refused: "A name can't be empty or start or end with a space." };
  if (name === "." || name === "..") return { refused: `"${name}" can't be a name.` };
  if (/[/\\]/.test(name)) return { refused: "A name can't hold / or \\." };
  if (/\p{Cc}/u.test(name)) return { refused: "A name can't hold control characters." };
  if (name.startsWith(TEMP_PREFIX)) return { refused: `A name can't start with ${TEMP_PREFIX}` };
  if (new TextEncoder().encode(name).length > NAME_BYTES)
    return { refused: "That name is too long for a file on Avalon Flow's computer." };
  return name;
};

/**
 * A path as a person reads it, from the top of the tree (`Clients/Harbourline/Brief.md`), as
 * its names. Never absolute, never `..`: each part must pass `checkName`.
 */
export const splitPath = (path: string): ReadonlyArray<string> | NameRefusal => {
  if (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[A-Za-z]:/.test(path) ||
    path.includes("\0")
  )
    return { refused: "A path in Files starts at the top of the tree, never at the computer's." };
  const parts = path.split("/").filter((part, index, all) => part !== "" || index < all.length - 1);
  if (parts.length > MAX_DEPTH) return { refused: "That path is deeper than Files goes." };
  const names: Array<string> = [];
  for (const part of parts) {
    const name = checkName(part);
    if (typeof name !== "string") return name;
    names.push(name);
  }
  return names;
};

/** A doc's title as a file name: separators and control characters out, kept short enough. */
export const fileNameOf = (title: string, extension: string) => {
  const base =
    title
      .normalize("NFC")
      .replace(/[/\\]/g, "-")
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+/, "") || "Untitled";
  let cut = base;
  while (new TextEncoder().encode(`${cut}${extension}`).length > NAME_BYTES) cut = cut.slice(0, -1);
  return `${cut.trim() || "Untitled"}${extension}`;
};

const bytesOf = (text: string) => new TextEncoder().encode(text).length;
/**
 * `Brief.md` taken: `Brief (2).md`, then `(3)`, keeping the extension. Stem, number and extension
 * share the 255 bytes: the stem gives way first, then an over-long extension. Always a valid name.
 */
export const numbered = (name: string, n: number) => suffixed(name, String(n));
/** `name` with `(label)` before its extension, within 255 bytes and still a valid name. */
export const suffixed = (name: string, label: string) => {
  const dot = name.lastIndexOf(".");
  let [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const mark = ` (${label})`;
  const trimmed = (text: string) => text.replace(/[ .]+$/u, "");
  while (stem.length > 0 && bytesOf(`${trimmed(stem)}${mark}${extension}`) > NAME_BYTES)
    stem = [...stem].slice(0, -1).join("");
  while (extension.length > 1 && bytesOf(`${trimmed(stem)}${mark}${extension}`) > NAME_BYTES)
    extension = [...extension].slice(0, -1).join("");
  const candidate = `${trimmed(stem) || "Untitled"}${mark}${extension.length > 1 ? extension : ""}`;
  const checked = checkName(candidate);
  return typeof checked === "string" ? checked : `Untitled${mark}`;
};
