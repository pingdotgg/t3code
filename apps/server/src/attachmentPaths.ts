// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous path containment helpers with no Effect context to yield Path from
import * as NodePath from "node:path";

export function hasVersionedText(extension: string) {
  return (
    extension === ".rtf" ||
    extension === ".pptx" ||
    extension === ".odp" ||
    extension === ".odt" ||
    extension === ".ods" ||
    extension === ".ipynb" ||
    extension === ".xlsx" ||
    extension === ".docx" ||
    extension === ".epub"
  );
}

// Current first, followed by older sidecars that must still be removed with the attachment.
function textSidecars(path: string): [string, ...string[]] {
  const legacy = `${path}.txt`;
  const extension = NodePath.extname(path).toLowerCase();
  if (!hasVersionedText(extension)) return [legacy];
  // Keep sidecars under <attachment id>.<extension>.txt for the pending-upload sweep.
  const base = path.slice(0, -extension.length) + extension;
  const v2 = `${base}-v2.txt`;
  if (extension === ".epub")
    return [`${base}-v5.txt`, `${base}-v4.txt`, `${base}-v3.txt`, v2, legacy];
  if (extension === ".pptx")
    return [
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      `${base}-v3.txt`,
      v2,
      legacy,
    ];
  if (extension === ".docx")
    return [`${base}-v6.txt`, `${base}-v5.txt`, `${base}-v4.txt`, `${base}-v3.txt`, v2, legacy];
  if (extension === ".ipynb" || extension === ".odt" || extension === ".xlsx")
    return [`${base}-v3.txt`, v2, legacy];
  return extension === ".rtf"
    ? [
        `${base}-v7.txt`,
        `${base}-v6.txt`,
        `${base}-v5.txt`,
        `${base}-v4.txt`,
        `${base}-v3.txt`,
        v2,
        legacy,
      ]
    : [v2, legacy];
}

export function extractedTextPath(path: string) {
  return textSidecars(path)[0];
}

export function attachmentStoragePaths(path: string) {
  return [path, ...textSidecars(path)];
}

export function normalizeAttachmentRelativePath(rawRelativePath: string): string | null {
  const normalized = NodePath.normalize(rawRelativePath).replace(/^[/\\]+/, "");
  if (normalized.length === 0 || normalized.startsWith("..") || normalized.includes("\0")) {
    return null;
  }
  return normalized.replace(/\\/g, "/");
}

export function resolveAttachmentRelativePath(input: {
  readonly attachmentsDir: string;
  readonly relativePath: string;
}): string | null {
  const normalizedRelativePath = normalizeAttachmentRelativePath(input.relativePath);
  if (!normalizedRelativePath) {
    return null;
  }

  const attachmentsRoot = NodePath.resolve(input.attachmentsDir);
  const filePath = NodePath.resolve(NodePath.join(attachmentsRoot, normalizedRelativePath));
  if (!filePath.startsWith(`${attachmentsRoot}${NodePath.sep}`)) {
    return null;
  }
  return filePath;
}
