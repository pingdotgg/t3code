// A name is one path part, checked before it is ever joined onto a disk path. Names that differ
// only in case or composition are one name in a folder, so no disk can fold two files into one.

/** A file Kin is still writing sits beside its target under this prefix, until it is renamed in. */
export const TEMP_PREFIX = ".kin-";
const NAME_BYTES = 255;
/** One folder per path part is plenty for a company's files; deeper is refused. */
export const MAX_DEPTH = 32;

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
    return { refused: "That name is too long for a file on Kin's computer." };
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

/** `Brief.md` taken: `Brief (2).md`, then `(3)`, keeping the extension. */
export const numbered = (name: string, n: number) => {
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const suffix = ` (${n})${extension}`;
  let cut = stem;
  while (cut.length > 0 && new TextEncoder().encode(`${cut}${suffix}`).length > NAME_BYTES)
    cut = cut.slice(0, -1);
  return `${cut.trimEnd()}${suffix}`;
};
