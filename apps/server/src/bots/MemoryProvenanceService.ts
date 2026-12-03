// Memory proposals live as `<id>.json` under `memory-proposals/` in the server
// home. Only an explicit human accept ever writes MEMORY.md; SOUL.md is never touched.
import {
  BotMemoryProposalError,
  BotMemoryProposal,
  mergeAcceptedMemory,
  BOT_MEMORY_MAX_BYTES,
  type BotId,
  type BotMemoryProposalAcceptInput,
  type BotMemoryProposalAcceptResult,
  type BotMemoryProposalDeleteInput,
  type BotMemoryProposalDeleteResult,
  type BotMemoryProposalListInput,
  type BotMemoryProposalListResult,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { BotStore } from "./BotStore.ts";
import * as CollectionStore from "./collectionStore.ts";

const RETENTION = 200;

export interface MemoryProposalProposeInput {
  readonly botId: BotId;
  readonly projectId: ProjectId;
  readonly mode: "append" | "replace";
  readonly category: BotMemoryProposal["category"];
  readonly text: string;
  readonly provenance: {
    readonly threadId: ThreadId;
    readonly runId?: string;
    readonly sourceLabel?: string;
    readonly fromUntrustedInput: boolean;
  };
}

export class MemoryProvenanceService extends Context.Service<
  MemoryProvenanceService,
  {
    readonly list: (
      input: BotMemoryProposalListInput,
    ) => Effect.Effect<BotMemoryProposalListResult, BotMemoryProposalError>;
    readonly subscribeList: (
      input: BotMemoryProposalListInput,
    ) => Stream.Stream<BotMemoryProposalListResult, BotMemoryProposalError>;
    readonly propose: (
      input: MemoryProposalProposeInput,
    ) => Effect.Effect<BotMemoryProposal, BotMemoryProposalError>;
    readonly accept: (
      input: BotMemoryProposalAcceptInput,
    ) => Effect.Effect<BotMemoryProposalAcceptResult, BotMemoryProposalError>;
    readonly delete: (
      input: BotMemoryProposalDeleteInput,
    ) => Effect.Effect<BotMemoryProposalDeleteResult, BotMemoryProposalError>;
  }
>()("simplycode/bots/MemoryProvenanceService") {}

const decodeProposal = Schema.decodeUnknownEffect(BotMemoryProposal);

const error = (message: string, cause?: unknown) =>
  new BotMemoryProposalError({ message, ...(cause === undefined ? {} : { cause }) });

const newestFirst = (proposals: ReadonlyArray<BotMemoryProposal>) =>
  proposals.slice().sort((left, right) => right.createdAt.localeCompare(left.createdAt));

const visible = (items: ReadonlyArray<BotMemoryProposal>, input: BotMemoryProposalListInput) =>
  newestFirst(
    items.filter(
      (proposal) =>
        (input.botId === undefined || proposal.botId === input.botId) &&
        (input.includeResolved === true || proposal.status === "pending"),
    ),
  );

export const layer = Layer.effect(
  MemoryProvenanceService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settingsService = yield* ServerSettingsService;
    const botStore = yield* BotStore;
    const store = yield* CollectionStore.makeCollectionStore({
      directory: config.baseDir + "/memory-proposals",
      kind: "memory proposal",
      decode: decodeProposal,
      decodeId: (value) => (value.length > 0 ? value : undefined),
    });

    const enabled = Effect.fn("MemoryProvenanceService.enabled")(function* () {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError((cause) => error("Could not read the server settings.", cause)),
      );
      return settings.botMemoryProvenanceEnabled === true;
    });

    const items = Effect.fn("MemoryProvenanceService.items")(function* () {
      return [...(yield* store.items()).values()];
    });

    // The ledger is bounded: past the retention the oldest resolved proposals go first.
    const prune = Effect.fn("MemoryProvenanceService.prune")(function* () {
      const all = yield* items();
      if (all.length <= RETENTION) return;
      const resolved = newestFirst(all.filter((proposal) => proposal.status !== "pending"));
      const excess = all.length - RETENTION;
      for (const proposal of resolved.slice(-excess)) {
        if (proposal.status === "pending") continue;
        yield* store.remove(proposal.id).pipe(Effect.ignore);
      }
    });

    const requirePending = Effect.fn("MemoryProvenanceService.requirePending")(function* (
      proposalId: string,
    ) {
      const proposal = yield* store.find(proposalId as BotMemoryProposal["id"]);
      if (proposal === undefined) {
        return yield* error("Memory proposal not found.");
      }
      if (proposal.status !== "pending") {
        return yield* error("That memory proposal is already resolved.");
      }
      return proposal;
    });

    const list = Effect.fn("MemoryProvenanceService.list")(function* (
      input: BotMemoryProposalListInput,
    ) {
      return { proposals: visible(yield* items(), input) } satisfies BotMemoryProposalListResult;
    });

    const propose = Effect.fn("MemoryProvenanceService.propose")(function* (
      input: MemoryProposalProposeInput,
    ) {
      if (!(yield* enabled())) {
        return yield* error("Bot memory provenance is not enabled on this server.");
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const id = yield* store
        .allocateId("proposal")
        .pipe(Effect.mapError((cause) => error("Could not allocate a proposal id.", cause)));
      const proposal: BotMemoryProposal = {
        id: id as BotMemoryProposal["id"],
        botId: input.botId,
        projectId: input.projectId,
        mode: input.mode,
        category: input.category,
        text: input.text as BotMemoryProposal["text"],
        provenance: {
          threadId: input.provenance.threadId,
          ...(input.provenance.runId === undefined ? {} : { runId: input.provenance.runId }),
          ...(input.provenance.sourceLabel === undefined
            ? {}
            : { sourceLabel: input.provenance.sourceLabel }),
          fromUntrustedInput: input.provenance.fromUntrustedInput,
        },
        status: "pending",
        createdAt,
        resolvedAt: null,
      };
      yield* store
        .write(proposal)
        .pipe(Effect.mapError((cause) => error("Could not write the memory proposal.", cause)));
      yield* prune();
      return proposal;
    });

    const accept = Effect.fn("MemoryProvenanceService.accept")(function* (
      input: BotMemoryProposalAcceptInput,
    ) {
      if (!(yield* enabled())) {
        return yield* error("Bot memory provenance is not enabled on this server.");
      }
      const proposal = yield* requirePending(input.proposalId);
      const { memory } = yield* botStore
        .get(proposal.botId)
        .pipe(Effect.mapError((cause) => error("Bot not found.", cause)));
      // MEMORY.md only, never SOUL.md: a proposal can change what the bot knows, not what it is.
      const next = mergeAcceptedMemory(memory, proposal);
      if (Buffer.byteLength(next, "utf8") > BOT_MEMORY_MAX_BYTES) {
        return yield* error("That would put the memory over its 16 KB limit. Condense it first.");
      }
      const memoryBytes = yield* botStore
        .writeMemory(proposal.botId, next)
        .pipe(Effect.mapError((cause) => error("Could not write the bot memory.", cause)));
      const resolvedAt = DateTime.formatIso(yield* DateTime.now);
      const resolved: BotMemoryProposal = {
        ...proposal,
        status: "accepted",
        resolvedAt,
      };
      yield* store
        .write(resolved)
        .pipe(Effect.mapError((cause) => error("Could not update the memory proposal.", cause)));
      return { proposal: resolved, memoryBytes } satisfies BotMemoryProposalAcceptResult;
    });

    const remove = Effect.fn("MemoryProvenanceService.delete")(function* (
      input: BotMemoryProposalDeleteInput,
    ) {
      const proposal = yield* requirePending(input.proposalId);
      const resolvedAt = DateTime.formatIso(yield* DateTime.now);
      const resolved: BotMemoryProposal = {
        ...proposal,
        status: "deleted",
        resolvedAt,
      };
      yield* store
        .write(resolved)
        .pipe(Effect.mapError((cause) => error("Could not update the memory proposal.", cause)));
      return { proposal: resolved } satisfies BotMemoryProposalDeleteResult;
    });

    return MemoryProvenanceService.of({
      list,
      subscribeList: (input) =>
        store.changes.pipe(
          Stream.map((current) => ({
            proposals: visible([...current.items.values()], input),
          })),
        ),
      propose,
      accept,
      delete: remove,
    });
  }),
);
