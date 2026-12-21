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
  const v3: [string, ...string[]] = [`${base}-v3.txt`, v2, legacy];
  if (extension === ".odt")
    return [
      `${base}-v23.txt`,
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
  if (extension === ".odp")
    return [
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
  if (extension === ".ods" || extension === ".xlsx") {
    const v7: [string, ...string[]] = [
      `${base}-v7.txt`,
      `${base}-v6.txt`,
      `${base}-v5.txt`,
      `${base}-v4.txt`,
      ...v3,
    ];
    return extension === ".xlsx" ? [`${base}-v8.txt`, ...v7] : v7;
  }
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
    const v16: [string, ...string[]] = [`${base}-v16.txt`, ...v15];
    const v17: [string, ...string[]] = [`${base}-v17.txt`, ...v16];
    if (extension === ".rtf") return v17;
    const v18: [string, ...string[]] = [`${base}-v18.txt`, ...v17];
    const v19: [string, ...string[]] = [`${base}-v19.txt`, ...v18];
    const v20: [string, ...string[]] = [`${base}-v20.txt`, ...v19];
    const v21: [string, ...string[]] = [`${base}-v21.txt`, ...v20];
    const v22: [string, ...string[]] = [`${base}-v22.txt`, ...v21];
    const v23: [string, ...string[]] = [`${base}-v23.txt`, ...v22];
    const v24: [string, ...string[]] = [`${base}-v24.txt`, ...v23];
    const v25: [string, ...string[]] = [`${base}-v25.txt`, ...v24];
    if (extension === ".epub") return [`${base}-v27.txt`, `${base}-v26.txt`, ...v25];
    return extension === ".docx"
      ? [
          `${base}-v34.txt`,
          `${base}-v33.txt`,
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
