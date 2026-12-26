import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@t3tools/contracts/checkpointDiff";
import { filePreviewKind, type FilePreviewKind } from "@t3tools/shared/filePreview";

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
// text-looking header would get a line count. .svg is XML; .db is shared with plain-text formats.
export function isBinaryFormat(path: string): boolean {
  return BINARY_FILE_KINDS.has(filePreviewKind({ name: path })) && !/\.(?:svg|db)$/i.test(path);
}

const patchPathToken = (line: string) => (line.endsWith("\t") ? line.slice(0, -1) : line);

// Clients count a patch's lines, so a binary format's text hunks become the line Git prints for
// a file it detects as binary.
export function collapseBinaryFormatPatches(output: string): string {
  // A process cut off at its output limit ends with a marker, which must stay last.
  const truncated = output.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER);
  const patch = truncated ? output.slice(0, -CHECKPOINT_DIFF_TRUNCATED_MARKER.length) : output;
  const lines = patch.split("\n");
  let kept: string[] | undefined;
  let inHeader = false;
  let skipping = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      skipping = false;
    } else if (skipping) {
      continue;
    } else if (
      inHeader &&
      /^(?:index .*|(?:new|deleted) file mode) (?:120000|160000)$/.test(line)
    ) {
      // A symlink's target path or a gitlink's commit ID is text even for image-like names.
      inHeader = false;
    } else if (line.startsWith("@@")) {
      inHeader = false;
    } else if (inHeader && line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
      const oldPath = patchPathToken(line.slice(4));
      const newPath = patchPathToken(lines[index + 1]!.slice(4));
      const path = newPath === "/dev/null" ? oldPath : newPath;
      if (isBinaryFormat(path.replace(/^"|"$/g, ""))) {
        kept ??= lines.slice(0, index);
        kept.push(`Binary files ${oldPath} and ${newPath} differ`);
        skipping = true;
        continue;
      }
    }
    kept?.push(line);
  }
  if (!kept) return output;
  // A skipped last section also skipped the patch's final newline.
  return (
    kept.join("\n") +
    (skipping && patch.endsWith("\n") ? "\n" : "") +
    (truncated ? CHECKPOINT_DIFF_TRUNCATED_MARKER : "")
  );
}
