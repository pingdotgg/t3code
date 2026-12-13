// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous path containment helpers with no Effect context to yield Path from
import * as NodePath from "node:path";

export function extractedTextPath(path: string) {
  // Keep the sidecar under <attachment id>.<extension>.txt for the pending-upload sweep.
  return /\.rtf$/i.test(path) ? `${path.slice(0, -4)}.rtf-v2.txt` : `${path}.txt`;
}

export function attachmentStoragePaths(path: string) {
  const legacyText = `${path}.txt`;
  const currentText = extractedTextPath(path);
  return legacyText === currentText ? [path, currentText] : [path, currentText, legacyText];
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
