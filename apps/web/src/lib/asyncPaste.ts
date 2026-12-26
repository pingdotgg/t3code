import { isVKey } from "@t3tools/client-runtime/text-paste";
import type { DesktopBridge } from "@t3tools/contracts/ipc";

import { randomUUID } from "./utils";

const CLIPBOARD_TIMEOUT_MS = 5_000;

export function isPasteShortcut(event: KeyboardEvent): boolean {
  return (
    isVKey(event) &&
    event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.isComposing
  );
}

const within = <T>(work: Promise<T>, timeoutMs: number): Promise<T> => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Timed out")), timeoutMs);
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer));
};

async function takeFiles(take: NonNullable<DesktopBridge["takeClipboardFiles"]>) {
  const input = document.createElement("input");
  Object.assign(input, { type: "file", multiple: true, hidden: true, id: randomUUID() });
  document.body.append(input);
  try {
    const isFolder = await take(input.id);
    const files = Array.from(input.files ?? []);
    return {
      files: files.filter((_, index) => !isFolder[index]),
      folders: files.filter((_, index) => isFolder[index]),
    };
  } finally {
    input.remove();
  }
}

/**
 * Reads what a native paste would deliver, without blocking the page while the app that owns the
 * clipboard answers. Folders come separately: a `DataTransfer` made here cannot mark them.
 */
export async function readClipboardForPaste(
  // TypeScript's Clipboard type has no `unsanitized` yet.
  clipboard: { read(options: { unsanitized: string[] }): Promise<ClipboardItem[]> },
  bridge: Pick<DesktopBridge, "takeWslImagePaste"> &
    Required<Pick<DesktopBridge, "takeClipboardFiles">>,
): Promise<{ data: DataTransfer; folders: File[] }> {
  const data = new DataTransfer();
  const read = async () => {
    // Sanitized HTML loses the comments and attributes that carry copied composer context.
    const reading = clipboard.read({ unsanitized: ["text/html"] });
    // Copied files do not wait for this read, so its failure must not go unhandled.
    reading.catch(() => {});
    const { files, folders } = await takeFiles(bridge.takeClipboardFiles);
    for (const file of files) data.items.add(file);
    if (files.length > 0 || folders.length > 0) return folders;
    for (const item of await reading) {
      for (const type of item.types) {
        if (type === "image/png") {
          data.items.add(new File([await item.getType(type)], "image.png", { type }));
        } else if (type === "text/plain" || type === "text/html") {
          data.setData(type, await (await item.getType(type)).text());
        }
      }
    }
    return folders;
  };
  const folders = await within(read(), CLIPBOARD_TIMEOUT_MS);
  if (data.types.length === 0 && folders.length === 0) {
    // WSLg offers a Windows screenshot only as a bitmap, which Chromium does not read.
    const png = await bridge.takeWslImagePaste?.();
    if (png) data.items.add(new File([Uint8Array.from(png)], "image.png", { type: "image/png" }));
  }
  return { data, folders };
}
