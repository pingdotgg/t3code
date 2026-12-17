import { importPath } from "./projectLink";

export function eligible(name: string) {
  const parts = name.split("/");
  return (
    name.length <= 255 &&
    parts.length <= 8 &&
    importPath(parts) === name &&
    /\.(txt|md|srt|vtt|csv)$/i.test(name)
  );
}

export async function scanFolder(root: FileSystemDirectoryHandle, current: () => boolean) {
  const files = new Map<string, FileSystemFileHandle>();
  let count = 0;
  async function visit(folder: FileSystemDirectoryHandle, prefix: string[]) {
    const directory = folder as FileSystemDirectoryHandle & {
      values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle>;
    };
    for await (const child of directory.values()) {
      if (!current() || ++count > 1000) throw new Error("Scan interrupted");
      const parts = [...prefix, child.name];
      const name = importPath(parts);
      if (!name) continue;
      if (child.kind === "directory") {
        if (parts.length < 8) await visit(child, parts);
      } else if (eligible(name)) {
        if (files.size >= 20) throw new Error("Too many files");
        files.set(name, child);
      }
    }
  }
  await visit(root, []);
  return files;
}

export async function createMissing(
  root: FileSystemDirectoryHandle,
  name: string,
  current: () => boolean,
) {
  if (!eligible(name)) throw new Error("Invalid path");
  const parts = name.split("/");
  const leaf = parts.pop();
  if (!leaf) throw new Error("Missing name");
  let directory = root;
  for (const part of parts) {
    if (!current()) throw new Error("Stopped");
    directory = await directory.getDirectoryHandle(part, { create: true });
  }
  try {
    await directory.getFileHandle(leaf);
    throw new Error("Already exists");
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
  if (!current()) throw new Error("Stopped");
  return directory.getFileHandle(leaf, { create: true });
}
