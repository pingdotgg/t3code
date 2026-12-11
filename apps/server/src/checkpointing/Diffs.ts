import { filePreviewKind, type FilePreviewKind } from "@t3tools/shared/filePreview";

export interface TurnDiffFileSummary {
  readonly path: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

const BINARY_FILE_KINDS: ReadonlySet<FilePreviewKind> = new Set([
  "pdf",
  "image",
  "video",
  "audio",
  "font",
  "archive",
  "sqlite",
  "docx",
  "xlsx",
  "pptx",
  "odt",
  "ods",
  "odp",
  "epub",
]);

// Git counts a file as binary only when its first 8 KB hold a NUL byte, so a PDF or image with a
// text-looking header would get a line count. SVG is the one text image format.
function isBinaryFormat(path: string): boolean {
  return BINARY_FILE_KINDS.has(filePreviewKind({ name: path })) && !/\.svg$/i.test(path);
}

const patchPathToken = (line: string) => (line.endsWith("\t") ? line.slice(0, -1) : line);

// Clients count a patch's lines, so a binary format's text hunks become the line Git prints for
// a file it detects as binary.
export function collapseBinaryFormatPatches(patch: string): string {
  const lines = patch.split("\n");
  const kept: string[] = [];
  let inHeader = false;
  let skipping = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      skipping = false;
    } else if (skipping) {
      continue;
    } else if (line.startsWith("@@")) {
      inHeader = false;
    } else if (inHeader && line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
      const oldPath = patchPathToken(line.slice(4));
      const newPath = patchPathToken(lines[index + 1]!.slice(4));
      const path = newPath === "/dev/null" ? oldPath : newPath;
      if (isBinaryFormat(path.replace(/^"|"$/g, ""))) {
        kept.push(`Binary files ${oldPath} and ${newPath} differ`);
        skipping = true;
        continue;
      }
    }
    kept.push(line);
  }
  // A skipped last section also skipped the patch's final newline.
  return kept.join("\n") + (skipping && patch.endsWith("\n") ? "\n" : "");
}

export function parseTurnDiffFilesFromNumstat(numstat: string): ReadonlyArray<TurnDiffFileSummary> {
  const records = numstat.split("\0");
  const files: TurnDiffFileSummary[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const counts = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!counts) continue;

    let path = record.slice(counts[0].length);
    let previousPath: string | undefined;
    if (path.length === 0) {
      previousPath = records[index + 1];
      path = records[index + 2] ?? "";
      index += 2;
    }
    if (path.length === 0) continue;

    const binary = counts[1] === "-" || isBinaryFormat(path);
    files.push({
      path,
      ...(previousPath === undefined ? {} : { previousPath }),
      additions: binary ? 0 : Number(counts[1]),
      deletions: binary ? 0 : Number(counts[2]),
    });
  }

  return files.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function isGitImport(
  file: TurnDiffFileSummary,
  authoredPaths: ReadonlySet<string> | null,
): boolean {
  return (
    authoredPaths !== null &&
    !authoredPaths.has(file.path) &&
    (file.previousPath === undefined || !authoredPaths.has(file.previousPath))
  );
}
