import {
  recordThreadCacheSave,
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

const folder = (environmentId: EnvironmentId) => encodeURIComponent(environmentId);
const ledgerPath = (environmentId: EnvironmentId) => `${folder(environmentId)}/thread-ledger.json`;
const threadPath = (environmentId: EnvironmentId, threadId: string) =>
  `${folder(environmentId)}/saved-threads/${encodeURIComponent(threadId)}.json`;

// Files from before the ledger. They cannot be listed, so the ledger counts their folder as one
// save, the oldest, and they stay readable until it no longer fits.
const UNLISTED = "";
const unlistedFolder = (environmentId: EnvironmentId) => `${folder(environmentId)}/threads`;
const unlistedPath = (environmentId: EnvironmentId, threadId: string) =>
  `${unlistedFolder(environmentId)}/${encodeURIComponent(threadId)}.json`;

/** Saved threads as files, the oldest deleted once an environment's exceed the cache limits. */
export function createThreadFiles(files: ThreadFilesBackend) {
  let queue: Promise<unknown> = Promise.resolve();

  const loadLedger = async (
    environmentId: EnvironmentId,
    savedAt: number,
  ): Promise<ThreadCacheLedger> => {
    const stored = decodeLedger(
      await files.readFile(ledgerPath(environmentId)).catch(() => undefined),
    );
    if (Option.isSome(stored)) return stored.value;
    const bytes = await files.filesSize(unlistedFolder(environmentId));
    return bytes === 0 ? [] : [{ key: UNLISTED, savedAt, bytes }];
  };

  /** Drops the unlisted copy of a thread that now has a listed one. */
  const replaceUnlisted = async (
    environmentId: EnvironmentId,
    threadId: string,
    ledger: ThreadCacheLedger,
  ): Promise<ThreadCacheLedger> => {
    if (ledger[0]?.key !== UNLISTED) return ledger;
    const path = unlistedPath(environmentId, threadId);
    const bytes = await files.filesSize(path);
    if (bytes === 0) return ledger;
    await files.removeFiles(path);
    const [unlisted, ...listed] = ledger;
    return [{ ...unlisted, bytes: Math.max(0, unlisted.bytes - bytes) }, ...listed];
  };

  const save = async (
    environmentId: EnvironmentId,
    threadId: string,
    contents: string,
    savedAt: number,
    wanted: () => boolean,
  ): Promise<boolean> => {
    const saved = await loadLedger(environmentId, savedAt);
    // Checked at the write: a reader can open the thread while the ledger loads.
    if (!wanted()) return false;
    const path = threadPath(environmentId, threadId);
    await files.writeCompressedFile(path, contents);
    const { ledger, evicted } = recordThreadCacheSave(
      await replaceUnlisted(environmentId, threadId, saved),
      { key: threadId, savedAt, bytes: await files.filesSize(path) },
    );
    for (const key of evicted) {
      await files.removeFiles(
        key === UNLISTED ? unlistedFolder(environmentId) : threadPath(environmentId, key),
      );
    }
    await files.writeFile(ledgerPath(environmentId), encodeLedger(ledger));
    return true;
  };

  return {
    read: async (environmentId: EnvironmentId, threadId: string): Promise<string | undefined> =>
      (await files.readFile(threadPath(environmentId, threadId))) ??
      (await files.readFile(unlistedPath(environmentId, threadId))),
    remove: async (environmentId: EnvironmentId, threadId: string): Promise<void> => {
      await files.removeFiles(threadPath(environmentId, threadId));
      await files.removeFiles(unlistedPath(environmentId, threadId));
    },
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
