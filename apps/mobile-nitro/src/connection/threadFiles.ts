import {
  recordThreadCacheSave,
  THREAD_CACHE_LIMITS,
  ThreadCacheLedger,
} from "@t3tools/client-runtime/platform/thread-cache-ledger";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface ThreadFilesBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly writeCompressedFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly filesSize: (path: string) => Promise<number>;
}

const LedgerJson = Schema.fromJsonString(ThreadCacheLedger);
const decodeLedger = Schema.decodeUnknownOption(LedgerJson);
const encodeLedger = Schema.encodeSync(LedgerJson);

const threadsPath = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/threads`;
const ledgerPath = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/thread-ledger.json`;

export const threadFilePath = (environmentId: EnvironmentId, threadId: string) =>
  `${threadsPath(environmentId)}/${encodeURIComponent(threadId)}.json`;

/** Saved threads as files, the oldest deleted once an environment's exceed the cache limits. */
export function createThreadFiles(files: ThreadFilesBackend) {
  let queue: Promise<unknown> = Promise.resolve();

  const save = async (
    environmentId: EnvironmentId,
    threadId: string,
    contents: string,
    savedAt: number,
    wanted: () => boolean,
  ): Promise<boolean> => {
    let saved = Option.getOrUndefined(
      decodeLedger(await files.readFile(ledgerPath(environmentId)).catch(() => undefined)),
    );
    if (saved === undefined) {
      // Files from before the ledger existed cannot be listed, so they stay only while they fit.
      if ((await files.filesSize(threadsPath(environmentId))) > THREAD_CACHE_LIMITS.bytes) {
        await files.removeFiles(threadsPath(environmentId));
      }
      saved = [];
    }
    // Checked at the write: a reader can open the thread while the ledger loads.
    if (!wanted()) return false;
    const path = threadFilePath(environmentId, threadId);
    await files.writeCompressedFile(path, contents);
    const { ledger, evicted } = recordThreadCacheSave(saved, {
      key: threadId,
      savedAt,
      bytes: await files.filesSize(path),
    });
    for (const evictedId of evicted) {
      await files.removeFiles(threadFilePath(environmentId, evictedId));
    }
    await files.writeFile(ledgerPath(environmentId), encodeLedger(ledger));
    return true;
  };

  return {
    /** Saves run one at a time, since each rewrites the ledger. Resolves to whether it wrote. */
    save: (
      environmentId: EnvironmentId,
      threadId: string,
      contents: string,
      savedAt: number,
      wanted: () => boolean,
    ): Promise<boolean> => {
      const run = queue.then(() => save(environmentId, threadId, contents, savedAt, wanted));
      queue = run.catch(() => undefined);
      return run;
    },
    /** Resolves once every save before it is done, so that the files can be deleted. */
    idle: async (): Promise<void> => {
      await queue;
    },
  };
}
