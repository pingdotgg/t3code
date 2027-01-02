// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous path containment helpers with no Effect context to yield Path from
import * as NodePath from "node:path";

// Bump only the formats whose extracted text changed. The original .txt sidecar has no version suffix.
const TEXT_VERSIONS = new Map([
  [".docx", 38],
  [".pptx", 31],
  [".xlsx", 10],
]);

// Agents read these formats themselves. Extracts from earlier releases still go with their attachment.
const RETIRED_TEXT_VERSIONS = new Map([
  [".epub", 27],
  [".ipynb", 12],
  [".odp", 13],
  [".ods", 8],
  [".odt", 25],
  [".rtf", 21],
]);

/**
 * Agents can reach every thread's files in the shared folder, so a stray command must not be able
 * to overwrite one. Links and copies of a file keep this mode.
 */
export const ATTACHMENT_FILE_MODE = 0o444;

export function hasVersionedText(extension: string) {
  return TEXT_VERSIONS.has(extension);
}

function textCache(path: string) {
  const extension = NodePath.extname(path).toLowerCase();
  const version = TEXT_VERSIONS.get(extension) ?? RETIRED_TEXT_VERSIONS.get(extension);
  return version === undefined
    ? undefined
    : { base: path.slice(0, -extension.length) + extension, version };
}

export function extractedTextPath(path: string) {
  const cache = textCache(path);
  return cache ? `${cache.base}-v${cache.version}.txt` : `${path}.txt`;
}

export function attachmentStoragePaths(path: string) {
  const paths = [path];
  const cache = textCache(path);
  if (cache) {
    for (let v = cache.version; v >= 2; v--) paths.push(`${cache.base}-v${v}.txt`);
  }
  paths.push(`${path}.txt`);
  return paths;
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
