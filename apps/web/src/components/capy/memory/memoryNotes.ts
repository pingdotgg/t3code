import { DRIVE_MEMORY_FOLDER } from "@t3tools/contracts";

/**
 * A memory is a markdown file in a drive's `memory/` folder. The front matter carries the title
 * and when it applies, so an agent that lists the folder can tell which notes to read.
 */
export interface MemoryNote {
  readonly title: string;
  readonly description: string;
  readonly body: string;
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

const unquote = (value: string) => {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
};

export function parseMemoryNote(text: string, fallbackTitle: string): MemoryNote {
  const match = FRONT_MATTER.exec(text);
  const fields = new Map<string, string>();
  for (const line of match?.[1]?.split(/\r?\n/) ?? []) {
    const colon = line.indexOf(":");
    if (colon > 0)
      fields.set(line.slice(0, colon).trim().toLowerCase(), unquote(line.slice(colon + 1)));
  }
  const body = (match ? text.slice(match[0].length) : text).replace(/^\s*\n/, "");
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return {
    title: fields.get("title") || heading || fallbackTitle,
    description: fields.get("description") ?? "",
    body: body.trimEnd(),
  };
}

const oneLine = (value: string) => JSON.stringify(value.replaceAll(/\s+/g, " ").trim());

export function serializeMemoryNote(note: MemoryNote): string {
  return `---\ntitle: ${oneLine(note.title)}\ndescription: ${oneLine(note.description)}\n---\n\n${note.body.trim()}\n`;
}

export function memoryNotePath(title: string, taken: ReadonlySet<string>): string {
  const slug =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 60) || "memory";
  let path = `${DRIVE_MEMORY_FOLDER}/${slug}.md`;
  for (let index = 2; taken.has(path); index += 1) {
    path = `${DRIVE_MEMORY_FOLDER}/${slug}-${index}.md`;
  }
  return path;
}
