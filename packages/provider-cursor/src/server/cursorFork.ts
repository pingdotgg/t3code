import type {
  createAgentPlatform,
  LocalAgentCheckpointRef,
  LocalAgentDocument,
  LocalAgentStore,
} from "@cursor/sdk";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** The saved conversation a new agent starts from. */
export interface CursorForkSource {
  readonly agentId: string;
  /** The workspace whose store holds the source agent. */
  readonly storeCwd: string;
  /** The last run the copy keeps. `null` keeps only the conversation the source inherited. */
  readonly afterRunId: string | null;
}

// Copying costs about 0.2 ms per blob and 10 ms per MiB, so these bound a copy to roughly 10 s.
const MAX_FORK_BLOBS = 50_000;
const MAX_FORK_BYTES = 512 * 1024 * 1024;
// SQLite calls block the shared worker, so other agents get a turn between batches.
const BLOBS_PER_BATCH = 100;

const tooLarge = () => new Error("The saved Grok Build conversation is too large to copy");
const incomplete = () => new Error("Part of the saved Grok Build conversation is missing");

/**
 * The checkpoint that holds the conversation as `runId` left it. The next run starts from this
 * same checkpoint, which is where a rewind returns. It is fixed once the run ends, so runs that
 * start or are rewound in the source meanwhile cannot change it.
 */
async function checkpointAfterRun(
  store: LocalAgentStore,
  agentId: string,
  runId: string,
): Promise<LocalAgentCheckpointRef> {
  const run = await store.runs.get({ agentId, runId });
  if (run === null) throw new Error("Grok Build no longer has the turn to fork from");
  if (run.status === "queued" || run.status === "running") {
    throw new Error("Grok Build has not finished the turn to fork from");
  }
  const saved = run.latestCheckpointRef;
  if (saved == null || saved.rootBlobId === run.startCheckpointRef?.rootBlobId) {
    throw new Error("Grok Build saved nothing from the turn to fork from");
  }
  return saved;
}

/** The checkpoint a forked agent was copied with, which its first run started from. */
async function inheritedCheckpoint(store: LocalAgentStore, agent: LocalAgentDocument) {
  const { items } = await store.runs.list({ filter: { agentIds: [agent.agentId], limit: 1 } });
  const inherited = items[0] === undefined ? agent.latestCheckpoint : items[0].startCheckpointRef;
  if (inherited == null) throw new Error("Grok Build saved nothing before the turn to fork from");
  return inherited;
}

async function listBlobs(store: LocalAgentStore, agentId: string) {
  const blobIds: Array<string> = [];
  let cursor: string | undefined;
  do {
    const page = await store.checkpoints.list({
      filter: {
        agentIds: [agentId],
        limit: MAX_FORK_BLOBS + 1,
        ...(cursor === undefined ? {} : { cursor }),
      },
    });
    blobIds.push(...page.items);
    if (blobIds.length > MAX_FORK_BLOBS) throw tooLarge();
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return blobIds;
}

async function readBlob(store: LocalAgentStore, agentId: string, blobId: string) {
  const data = await store.checkpoints.get({ agentId, blobId });
  if (data === null) throw incomplete();
  return data;
}

// The SDK skips messages and turns it cannot find, so a gap in the copy would pass unnoticed.
function missesHistory(state: object, blobIds: ReadonlySet<string>) {
  return ["rootPromptMessagesJson", "turns"].some((field) => {
    const refs: unknown = Reflect.get(state, field);
    return (
      Array.isArray(refs) &&
      refs.some(
        (ref) => ref instanceof Uint8Array && !blobIds.has(Buffer.from(ref).toString("hex")),
      )
    );
  });
}

/**
 * Prepares an independent copy of an agent's saved conversation as a new agent.
 * The SDK has no fork call, so `copy` copies the checkpoint blobs and the key that reads them.
 * The caller owns the copy: `discard` removes it when `copy` fails or nobody takes the agent.
 */
export const prepareCursorFork = Effect.fn("prepareCursorFork")(function* <E>(input: {
  readonly source: CursorForkSource;
  readonly sourceStore: LocalAgentStore | undefined;
  readonly targetStore: LocalAgentStore | undefined;
  readonly targetCwd: string | undefined;
  readonly name: string | undefined;
  readonly createAgentPlatform: typeof createAgentPlatform;
  readonly toError: (cause: unknown) => E;
}) {
  const { source, sourceStore, targetStore, targetCwd } = input;
  const fail = (message: string) => Effect.fail(input.toError(new Error(message)));
  if (sourceStore === undefined || targetStore === undefined || targetCwd === undefined) {
    return yield* fail("Cursor's agent store is unavailable.");
  }
  // A write cut short by an interrupt could land after cleanup, so each step runs to its end.
  const step = <A>(run: () => Promise<A>) =>
    Effect.uninterruptible(Effect.tryPromise({ try: run, catch: input.toError }));
  const eachBlob = (blobIds: ReadonlyArray<string>, visit: (blobId: string) => Promise<void>) =>
    Effect.forEach(
      Array.from({ length: Math.ceil(blobIds.length / BLOBS_PER_BATCH) }, (_, index) =>
        blobIds.slice(index * BLOBS_PER_BATCH, (index + 1) * BLOBS_PER_BATCH),
      ),
      (batch) =>
        step(async () => {
          for (const blobId of batch) await visit(blobId);
        }).pipe(Effect.andThen(Effect.yieldNow)),
      { discard: true },
    );

  const agentId = `agent-${yield* randomUuidV4}`;
  const now = yield* Clock.currentTimeMillis;

  const copy = Effect.gen(function* () {
    const sourceAgent = yield* step(() => sourceStore.agents.get({ agentId: source.agentId }));
    if (sourceAgent === null)
      return yield* fail("Grok Build no longer has the source conversation");
    const { afterRunId } = source;
    const checkpoint = yield* step(() =>
      afterRunId === null
        ? inheritedCheckpoint(sourceStore, sourceAgent)
        : checkpointAfterRun(sourceStore, source.agentId, afterRunId),
    );
    const blobIds = yield* step(() => listBlobs(sourceStore, source.agentId));
    const copied = new Set(blobIds);
    if (!copied.has(checkpoint.rootBlobId)) return yield* Effect.fail(input.toError(incomplete()));
    // Measured before any write, because the orchestrator retries a failed fork.
    let bytes = 0;
    yield* eachBlob(blobIds, async (blobId) => {
      bytes += (await readBlob(sourceStore, source.agentId, blobId)).byteLength;
      if (bytes > MAX_FORK_BYTES) throw tooLarge();
    });

    // Holds the key to the blobs. The owner of a run still going in the source is not the copy's.
    const { localRunOwner: _owner, ...sdkMetadata } = sourceAgent.sdkMetadata ?? {};
    yield* step(() =>
      targetStore.agents.create({
        agent: {
          agentId,
          cwd: targetCwd,
          status: "idle",
          activeRunId: null,
          name: input.name ?? null,
          createdAt: now,
          updatedAt: now,
          latestCheckpoint: checkpoint,
          sdkMetadata,
        },
      }),
    );
    yield* eachBlob(blobIds, async (blobId) => {
      const data = await readBlob(sourceStore, source.agentId, blobId);
      await targetStore.checkpoints.create({ agentId, blobId, data });
    });
    yield* step(async () => {
      const { checkpointStore } = await input.createAgentPlatform({
        workspaceRef: targetCwd,
        localStore: targetStore,
      });
      const state = await checkpointStore.loadLatest(agentId);
      if (typeof state !== "object" || state === null) {
        throw new Error("The saved Grok Build conversation could not be read");
      }
      if (missesHistory(state, copied)) throw incomplete();
      // The goal stays with the source. Even a paused or cleared goal can start again.
      if (Reflect.get(state, "goalState") !== undefined) {
        Reflect.set(state, "goalState", undefined);
        await checkpointStore.saveCheckpoint(agentId, state);
      }
    });
  });

  return {
    agentId,
    // Without a hold, the SQLite store reopens the agent's database for every blob.
    copy: Effect.acquireUseRelease(
      Effect.sync(() => [
        sourceStore.retainAgent?.(source.agentId),
        targetStore.retainAgent?.(agentId),
      ]),
      () => copy,
      (holds) =>
        Effect.promise(async () => {
          for (const release of holds) await release?.().catch(() => undefined);
        }),
    ),
    discard: Effect.promise(async () => {
      const filter = { agentIds: [agentId] };
      await targetStore.checkpoints.delete({ filter }).catch(() => undefined);
      await targetStore.agents.delete({ filter }).catch(() => undefined);
    }),
  };
});
