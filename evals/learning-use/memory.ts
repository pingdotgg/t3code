import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DreamRunId,
  type Learning,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../apps/server/src/config.ts";
import * as LearningRecall from "../../apps/server/src/learning/LearningRecall.ts";
import * as LearningStore from "../../apps/server/src/learning/LearningStore.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import { type Case, type Note, otherNotes } from "./cases.ts";

/** The server's own store and recall, on a database of their own in `directory`. */
export const layer = (directory: string) =>
  LearningRecall.layer.pipe(
    Layer.provideMerge(LearningStore.layer),
    Layer.provideMerge(ServerSettings.layerTest({ dreamingEnabled: true })),
    Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
  );

const projectId = ProjectId.make("acme-app");
const learnedAt = "2026-06-02T12:00:00.000Z";

const save = Effect.fnUntraced(function* (id: string, notes: ReadonlyArray<Note>) {
  const store = yield* LearningStore.LearningStore;
  const covered = (yield* store.coveredUntil) ?? learnedAt;
  yield* store.applyRun({
    id: DreamRunId.make(id),
    trigger: "manual",
    windowStart: covered,
    windowEnd: covered,
    startedAt: covered,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    threadCount: 1,
    estimatedInputTokens: 1,
    rejectedCount: 0,
    clippedCount: 0,
    skippedThreadCount: 0,
    operations: notes.map(({ kind, ...text }) => ({
      type: "create",
      kind,
      text,
      projectId,
      evidence: [
        {
          threadId: ThreadId.make("thread-old"),
          sourceKind: "user_message",
          sourceId: "message-1",
          quote: "No, not like that",
          observedAt: covered,
        },
      ],
      supersedes: null,
    })),
  });
});

/** A note to give when a tool call shows one of its `anchors`. */
export interface MomentNote {
  readonly anchors: ReadonlyArray<string>;
  readonly line: string;
}

/** A path (`src/copy`, `config.js`) or an error code (`ERR_LEDGER_4417`): text no other subject has. */
const ANCHOR = /[\w.-]+(?:\/[\w-]+)+(?:\.\w+)?|[\w-]+\.[a-z]{2,4}\b|[A-Z][A-Z\d]*_[A-Z\d_]+/gu;

/** What a learning is about: the nodes that link it to others in the graph. */
const namesIn = ({ situation, guidance, reason }: Learning) =>
  [situation, guidance, reason].flatMap((text) => [
    ...(text.match(ANCHOR) ?? []),
    ...(text.match(/\b(?:[A-Z]{3,}|[a-z]+[A-Z]\w+)\b/gu) ?? []),
  ]);

/** The limit before every note that fits 32,000 bytes was given. */
const SMALL_BLOCK_BYTES = 3_200;

/** The block with only those of its notes that fit `maxBytes`. */
const shrink = (block: string, maxBytes: number) => {
  const [tag, head, ...notes] = block.split("\n");
  const tail = notes.pop()!;
  let room = maxBytes - Buffer.byteLength([tag, head, tail].join("\n"));
  const kept = notes.filter((note) => {
    const bytes = Buffer.byteLength(note) + 1;
    if (bytes > room) return false;
    room -= bytes;
    return true;
  });
  return [tag, head, ...kept, tail].join("\n");
};

/** A small block with its notes in full up to `fullBytes`, then only when each of the rest applies. */
const renderIndex = (block: string, learnings: ReadonlyArray<Learning>, fullBytes: number) => {
  const lines = shrink(block.replace(HINT, INDEX_HINT), fullBytes).split("\n");
  const full = lines.join("\n");
  const rest = learnings.filter(({ guidance }) => !full.includes(guidance));
  lines.splice(-1, 0, ...rest.map(({ situation }) => `- ${situation}`));
  return shrink(lines.join("\n"), SMALL_BLOCK_BYTES);
};

/** Fills the database and returns what the server would give a thread that starts with `task`. */
export const remember = Effect.fn("remember")(function* (
  { bank, note, related = [], otherNotes: others, task }: Case,
  withNote: boolean,
  sample = 1,
) {
  if (bank === undefined) {
    yield* save("run-1", withNote && note !== undefined ? [note, ...related] : []);
    // The rest must be newer: of notes that rank alike, the block takes the newest.
    yield* Effect.sleep("5 millis");
    yield* save("run-2", otherNotes(others));
  } else {
    // Which note is newest changes by sample and is the same for every arm.
    const first = (sample * 7) % bank.length;
    const turned = [...bank.slice(first), ...bank.slice(0, first)];
    yield* save(
      "run-1",
      turned.filter((one) => withNote || one !== note),
    );
  }
  const recall = yield* LearningRecall.LearningRecall;
  const block = yield* recall.blockForThread({
    threadId: ThreadId.make("thread-new"),
    projectId,
    firstMessage: task,
  });
  const store = yield* LearningStore.LearningStore;
  const { learnings } = yield* store.list({ status: "active", limit: 200 });
  const small = shrink(block, SMALL_BLOCK_BYTES);
  const left = learnings.filter(({ guidance }) => !small.includes(guidance));
  const line = (learning: Learning) =>
    `- When: ${learning.situation} | Do: ${learning.guidance} | Why: ${learning.reason}`;
  const momentNotes = left.flatMap((learning) => {
    const anchors = learning.situation.match(ANCHOR) ?? [];
    return anchors.length === 0 ? [] : [{ learning, anchors, line: line(learning) }];
  });
  return {
    block,
    small,
    index: renderIndex(block, learnings, 0),
    mixed: renderIndex(block, learnings, SMALL_BLOCK_BYTES / 2),
    everything: [
      ...block.split("\n").slice(0, 2),
      ...learnings.map((learning) => line(learning).replace("- ", `- (${learning.kind}) `)),
      block.split("\n").at(-1)!,
    ].join("\n"),
    momentNotes: momentNotes.map(({ anchors, line }): MomentNote => ({ anchors, line })),
    graphNotes: momentNotes.map(({ learning, anchors, line: own }): MomentNote => {
      const names = namesIn(learning);
      const linked = left.filter(
        (other) => other !== learning && namesIn(other).some((name) => names.includes(name)),
      );
      return { anchors, line: [own, ...linked.map(line)].join("\n") };
    }),
  };
});

const INDEX_HINT =
  "A line without `Do:` only says when a note applies. When one fits what you are doing, get what to do with `t3_learning_search`, using two or three words of that line.";
const HINT = "If `t3_learning_search` is available, it finds more.";
const WHEN_HINT =
  "This is only part of them. Search the rest with `t3_learning_search` when a project command fails, using words from the error, and before you work around a failure.";

type Given = Effect.Success<ReturnType<typeof remember>>;
export interface Arm {
  /** What goes into the instructions. */
  readonly text?: (given: Given) => string;
  readonly search: boolean;
  /** The notes the small block left out that the hook gives. */
  readonly moment?: (given: Given) => ReadonlyArray<MomentNote>;
  /** False when the note the task needs was never learned. */
  readonly note?: boolean;
}

const block = (given: Given) => given.block;
const small = (given: Given) => given.small;

/** `shipped` is what the server does today. `small` and those after it have a tenth of the room. */
export const arms = {
  nothing: { search: false },
  block: { text: block, search: false },
  search: { search: true },
  shipped: { text: block, search: true },
  everything: { text: ({ everything }) => everything, search: true },
  "wrong-notes": { text: block, search: false, note: false },
  small: { text: small, search: true },
  "when-hint": {
    text: (given) => {
      if (!given.small.includes(HINT)) throw new Error("The server's search hint changed.");
      return given.small.replace(HINT, WHEN_HINT);
    },
    search: true,
  },
  index: { text: ({ index }) => index, search: true },
  mixed: { text: ({ mixed }) => mixed, search: true },
  moment: { text: small, search: true, moment: ({ momentNotes }) => momentNotes },
  graph: { text: small, search: true, moment: ({ graphNotes }) => graphNotes },
} satisfies Record<string, Arm>;
export type ArmId = keyof typeof arms;

export const instructions = (arm: Arm, given: Given) =>
  buildRuntimeInstructions({
    harness: "Claude Code",
    pullRequestLinking: false,
    learnings: arm.text?.(given),
  });
