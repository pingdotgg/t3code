// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous path containment helpers with no Effect context to yield Path from
import * as NodePath from "node:path";

export function hasVersionedText(extension: string) {
  return (
    extension === ".rtf" ||
    extension === ".pptx" ||
    extension === ".odp" ||
    extension === ".ipynb" ||
    extension === ".xlsx" ||
    extension === ".docx" ||
    extension === ".epub"
  );
}

// Current first, followed by older sidecars that must still be removed with the attachment.
export function attachmentTextSidecarPaths(path: string): [string, ...string[]] {
  const legacy = `${path}.txt`;
  const extension = NodePath.extname(path).toLowerCase();
  if (!hasVersionedText(extension)) return [legacy];
  // Keep sidecars under <attachment id>.<extension>.txt for the pending-upload sweep.
  const base = path.slice(0, -extension.length) + extension;
  const v2 = `${base}-v2.txt`;
  if (extension === ".docx" || extension === ".ipynb" || extension === ".epub")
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
  return attachmentTextSidecarPaths(path)[0];
}

const THREAD_VIEWS_DIR = "threads";
const ATTACHMENT_ID_THREAD_SEGMENT =
  /^([a-z0-9_-]+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[a-z0-9]{1,10})?$/i;

/** The folder agents are pointed at: it holds links to one thread's attachments only. */
export function threadAttachmentViewDir(attachmentsDir: string, threadSegment: string) {
  return NodePath.join(NodePath.resolve(attachmentsDir), THREAD_VIEWS_DIR, threadSegment);
}

/** The per-thread link for a file stored flat in the attachments folder. */
export function threadAttachmentViewPath(storedPath: string): string | null {
  const fileName = NodePath.basename(storedPath);
  const attachmentId = fileName.split(".", 1)[0] ?? "";
  const segment = attachmentId.match(ATTACHMENT_ID_THREAD_SEGMENT)?.[1]?.toLowerCase();
  return segment === undefined
    ? null
    : NodePath.join(threadAttachmentViewDir(NodePath.dirname(storedPath), segment), fileName);
}

export function attachmentStoragePaths(path: string) {
  const stored = [path, ...attachmentTextSidecarPaths(path)];
  return [
    ...stored,
    ...stored.flatMap((file) => {
      const view = threadAttachmentViewPath(file);
      return view === null ? [] : [view];
    }),
  ];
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
