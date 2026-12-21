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
export function attachmentTextSidecarPaths(path: string): [string, ...string[]] {
  const legacy = `${path}.txt`;
  const extension = NodePath.extname(path).toLowerCase();
  if (!hasVersionedText(extension)) return [legacy];
  // Keep sidecars under <attachment id>.<extension>.txt for the pending-upload sweep.
  const base = path.slice(0, -extension.length) + extension;
  const v2 = `${base}-v2.txt`;
  const v3: [string, ...string[]] = [`${base}-v3.txt`, v2, legacy];
  if (extension === ".odt")
    return [
      `${base}-v22.txt`,
      `${base}-v21.txt`,
      `${base}-v20.txt`,
      `${base}-v19.txt`,
      `${base}-v18.txt`,
      `${base}-v17.txt`,
      `${base}-v16.txt`,
      `${base}-v15.txt`,
      `${base}-v14.txt`,
      `${base}-v13.txt`,
      `${base}-v12.txt`,
      `${base}-v11.txt`,
      `${base}-v10.txt`,
      `${base}-v9.txt`,
      `${base}-v8.txt`,
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      ...v3,
    ];
  if (extension === ".ipynb")
    return [
      `${base}-v10.txt`,
      `${base}-v9.txt`,
      `${base}-v8.txt`,
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      ...v3,
    ];
  if (extension === ".odp")
    return [
      `${base}-v10.txt`,
      `${base}-v9.txt`,
      `${base}-v8.txt`,
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      ...v3,
    ];
  if (extension === ".ods" || extension === ".xlsx")
    return [`${base}-v7.txt`, `${base}-v6.txt`, `${base}-v5.txt`, `${base}-v4.txt`, ...v3];
  if (
    extension === ".epub" ||
    extension === ".rtf" ||
    extension === ".docx" ||
    extension === ".pptx"
  ) {
    const v7: [string, ...string[]] = [
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      `${base}-v3.txt`,
      v2,
      legacy,
    ];
    const v10: [string, ...string[]] = [
      `${base}-v10.txt`,
      `${base}-v9.txt`,
      `${base}-v8.txt`,
      ...v7,
    ];
    const v12: [string, ...string[]] = [`${base}-v12.txt`, `${base}-v11.txt`, ...v10];
    const v13: [string, ...string[]] = [`${base}-v13.txt`, ...v12];
    const v14: [string, ...string[]] = [`${base}-v14.txt`, ...v13];
    const v15: [string, ...string[]] = [`${base}-v15.txt`, ...v14];
    if (extension === ".rtf") return v15;
    const v16: [string, ...string[]] = [`${base}-v16.txt`, ...v15];
    const v17: [string, ...string[]] = [`${base}-v17.txt`, ...v16];
    const v18: [string, ...string[]] = [`${base}-v18.txt`, ...v17];
    const v19: [string, ...string[]] = [`${base}-v19.txt`, ...v18];
    const v20: [string, ...string[]] = [`${base}-v20.txt`, ...v19];
    const v21: [string, ...string[]] = [`${base}-v21.txt`, ...v20];
    const v22: [string, ...string[]] = [`${base}-v22.txt`, ...v21];
    const v23: [string, ...string[]] = [`${base}-v23.txt`, ...v22];
    const v24: [string, ...string[]] = [`${base}-v24.txt`, ...v23];
    const v25: [string, ...string[]] = [`${base}-v25.txt`, ...v24];
    if (extension === ".epub") return [`${base}-v26.txt`, ...v25];
    return extension === ".docx"
      ? [
          `${base}-v32.txt`,
          `${base}-v31.txt`,
          `${base}-v30.txt`,
          `${base}-v29.txt`,
          `${base}-v28.txt`,
          `${base}-v27.txt`,
          `${base}-v26.txt`,
          ...v25,
        ]
      : [`${base}-v27.txt`, `${base}-v26.txt`, ...v25];
  }
  return [v2, legacy];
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
