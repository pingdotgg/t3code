import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import type { AttachmentPreviewFile, downloadAttachmentForPreview } from "./attachmentDownload";

// Keep recent originals while the app is running. Shared files retain the normal native
// handoff lifetime when evicted, since another app may still be reading them.
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 8;

interface Original {
  readonly file: AttachmentPreviewFile;
  readonly size: number;
  readonly currentSize: () => number;
  leases: number;
  retained: boolean;
}

const originals = new Map<string, Original>();

export function mediaDownloadCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  revision: string | undefined,
  name: string,
  mimeType: string,
): string | null {
  if (
    !revision ||
    !/^(video\/|image\/gif(?:$|;))/i.test(mimeType) ||
    (resource._tag !== "media-file" &&
      resource._tag !== "draft-workspace-file" &&
      resource._tag !== "workspace-file")
  )
    return null;
  return JSON.stringify([
    environmentId,
    resource._tag,
    resource._tag === "draft-workspace-file" ? resource.cwd : resource.threadId,
    resource.path,
    revision,
    name,
    mimeType,
  ]);
}

function evict(key: string, original: Original) {
  originals.delete(key);
  original.retained = false;
  if (original.leases === 0) original.file.dispose();
}

function lease(original: Original): AttachmentPreviewFile {
  original.leases++;
  let released = false;
  return {
    uri: original.file.uri,
    share: async (signal, sourceIdentifier) => {
      if (!released) await original.file.share(signal, sourceIdentifier);
    },
    dispose: () => {
      if (released) return;
      released = true;
      original.leases--;
      if (!original.retained && original.leases === 0) original.file.dispose();
    },
  };
}

/** The caller must freshly authorize this exact revision before acquiring a local file. */
export function acquireCachedMediaDownload(key: string): AttachmentPreviewFile | null {
  const original = originals.get(key);
  if (!original) return null;
  if (original.currentSize() !== original.size) {
    evict(key, original); // Native cache directories can be purged under storage pressure.
    return null;
  }
  originals.delete(key);
  originals.set(key, original);
  return lease(original);
}

function retain(key: string, original: Original) {
  original.retained = true;
  originals.set(key, original);
  let bytes = 0;
  for (const item of originals.values()) bytes += item.size;
  for (const [oldest, item] of originals) {
    if (bytes <= MAX_BYTES && originals.size <= MAX_FILES) break;
    bytes -= item.size;
    evict(oldest, item);
  }
}

type DownloadInput = Parameters<typeof downloadAttachmentForPreview>[0] & {
  readonly key: string;
  readonly verify: (signal: AbortSignal) => Promise<boolean>;
};

interface Transfer {
  readonly controller: AbortController;
  readonly result: Promise<Original | null>;
  readers: number;
}
const transfers = new Map<string, Transfer>();

function start(input: DownloadInput): Transfer {
  const controller = new AbortController();
  const signal = controller.signal;
  const result = (async () => {
    const { downloadAttachmentForPreview } = await import("./attachmentDownload");
    const file = await downloadAttachmentForPreview({ ...input, signal, reusable: true });
    if (!file) return null;
    try {
      const { File } = await import("expo-file-system");
      const local = new File(file.uri);
      const original: Original = {
        file,
        size: local.size,
        currentSize: () => local.size,
        leases: 1,
        retained: false,
      };
      const canRetain = original.size > 0 && original.size <= MAX_BYTES;
      // Host files can change in place. Recheck after the GET only if we can reuse its result.
      if (canRetain && !signal.aborted && !(await input.verify(signal))) {
        throw new Error(m(msg("The file could not be loaded. Please try again.")));
      }
      if (signal.aborted) {
        file.dispose();
        return null;
      }
      if (canRetain) retain(input.key, original);
      return original;
    } catch (error) {
      file.dispose();
      throw error;
    }
  })();
  const transfer = { controller, result, readers: 0 };
  transfers.set(input.key, transfer);
  return transfer;
}

export async function downloadVersionedMedia(
  input: DownloadInput,
): Promise<AttachmentPreviewFile | null> {
  if (input.signal.aborted) return null;
  const hit = acquireCachedMediaDownload(input.key);
  if (hit) return hit;
  const transfer = transfers.get(input.key) ?? start(input);
  transfer.readers++;
  // Each operation owns its cancellation. Stop the underlying GET only after its last reader leaves.
  const cancelled = Promise.withResolvers<null>();
  const cancel = () => cancelled.resolve(null);
  input.signal.addEventListener("abort", cancel, { once: true });
  try {
    const original = await Promise.race([transfer.result, cancelled.promise]);
    return original && !input.signal.aborted ? lease(original) : null;
  } finally {
    input.signal.removeEventListener("abort", cancel);
    if (--transfer.readers === 0) {
      if (transfers.get(input.key) === transfer) transfers.delete(input.key);
      transfer.controller.abort();
      void transfer.result.then(
        (original) => {
          if (original && --original.leases === 0 && !original.retained) original.file.dispose();
        },
        () => {},
      );
    }
  }
}
