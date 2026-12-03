// Memory proposals live as `<id>.json` under `memory-proposals/` in the server
// home. Only an explicit human accept ever writes MEMORY.md; SOUL.md is never touched.
import {
  BotMemoryProposalError,
  BotMemoryProposal,
  formatMemoryProposalCitation,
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { BotStore } from "./BotStore.ts";
import * as CollectionStore from "./collectionStore.ts";

const RETENTION = 200;

/**
 * Pending proposals are review work a human has not done yet. Piling them up
 * without bound would bury the review queue, so past this cap `propose`
 * refuses with an error the proposing bot can read â€” the bot stays informed
 * that its memory update did not land, instead of a silent discard.
 */
const MEMORY_PROPOSAL_MAX_PENDING_PER_BOT = 25;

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

/**
 * True when the memory already carries what accepting this proposal would
 * write, so a re-accept (retried request, or a crash mid-resolution) applies
 * nothing twice. Append uses containment; replace uses equality.
 */
const alreadyApplied = (memory: string, proposal: BotMemoryProposal): boolean => {
  const citation = formatMemoryProposalCitation(proposal);
  return proposal.mode === "replace" ? memory.trim() === citation : memory.includes(citation);
};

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
    // Accepts and deletes mutate both MEMORY.md and the proposal record; one
    // service-wide permit makes each pair of writes atomic against the others.
    // Contention is nil â€” these are human clicks â€” so per-bot keying would
    // buy nothing over the single permit.
    const mutex = yield* Semaphore.make(1);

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

    /**
     * Joins the current memory of bots with a pending replace-mode proposal,
     * so a reviewer sees what the replacement would overwrite without
     * navigating away. Bounded: few bots, at most BOT_MEMORY_MAX_BYTES each.
     */
    const withReplaceMemory = Effect.fnUntraced(function* (
      proposals: ReadonlyArray<BotMemoryProposal>,
    ) {
      const replaceBotIds = [
        ...new Set(
          proposals
            .filter((proposal) => proposal.mode === "replace" && proposal.status === "pending")
            .map((proposal) => proposal.botId),
        ),
      ];
      if (replaceBotIds.length === 0) return { proposals };
      const memoryByBotId: Record<string, string> = {};
      for (const botId of replaceBotIds) {
        const got = yield* botStore.get(botId).pipe(Effect.result);
        if (Result.isSuccess(got)) memoryByBotId[botId] = got.success.memory;
      }
      return { proposals, memoryByBotId };
    });

    const list = Effect.fn("MemoryProvenanceService.list")(function* (
      input: BotMemoryProposalListInput,
    ) {
      return yield* withReplaceMemory(visible(yield* items(), input));
    });

    const propose = Effect.fn("MemoryProvenanceService.propose")(function* (
      input: MemoryProposalProposeInput,
    ) {
      if (!(yield* enabled())) {
        return yield* error("Bot memory provenance is not enabled on this server.");
      }
      // Validation lives at the service boundary, not just in the MCP handler:
      // a blank or oversized text must never reach disk, because the proposal
      // schema requires non-empty text and a violating file is undecodable
      // corruption on every later read.
      const text = input.text.trim();
      if (text.length === 0) {
        return yield* error("Memory text cannot be blank.");
      }
      if (Buffer.byteLength(text, "utf8") > BOT_MEMORY_MAX_BYTES) {
        return yield* error(
          `That memory text is ${Buffer.byteLength(text, "utf8")} bytes; even a full replacement is limited to ${BOT_MEMORY_MAX_BYTES} bytes. Condense it first.`,
        );
      }
      const pendingForBot = (yield* items()).filter(
        (proposal) => proposal.botId === input.botId && proposal.status === "pending",
      ).length;
      if (pendingForBot >= MEMORY_PROPOSAL_MAX_PENDING_PER_BOT) {
        return yield* error(
          `This bot already has ${MEMORY_PROPOSAL_MAX_PENDING_PER_BOT} memory proposals waiting for human review. The memory update was not saved: a human must accept or delete some pending proposals before new ones can be proposed.`,
        );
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
        text: text as BotMemoryProposal["text"],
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

    const accept = Effect.fn("MemoryProvenanceService.accept")(
      (input: BotMemoryProposalAcceptInput) =>
        mutex.withPermits(1)(
          Effect.gen(function* () {
            if (!(yield* enabled())) {
              return yield* error("Bot memory provenance is not enabled on this server.");
            }
            const proposal = yield* store.find(input.proposalId as BotMemoryProposal["id"]);
            if (proposal === undefined) {
              return yield* error("Memory proposal not found.");
            }
            if (proposal.status === "deleted") {
              return yield* error("That memory proposal was deleted.");
            }
            const { memory } = yield* botStore
              .get(proposal.botId)
              .pipe(Effect.mapError((cause) => error("Bot not found.", cause)));
            // Re-accepting an already-accepted proposal is a success no-op:
            // the human's decision stands and nothing is applied twice.
            if (proposal.status === "accepted") {
              return {
                proposal,
                memoryBytes: Buffer.byteLength(memory, "utf8"),
              } satisfies BotMemoryProposalAcceptResult;
            }
            let memoryBytes = Buffer.byteLength(memory, "utf8");
            if (!alreadyApplied(memory, proposal)) {
              // MEMORY.md only, never SOUL.md: a proposal can change what the
              // bot knows, not what it is.
              const next = mergeAcceptedMemory(memory, proposal);
              if (Buffer.byteLength(next, "utf8") > BOT_MEMORY_MAX_BYTES) {
                return yield* error(
                  "That would put the memory over its 16 KB limit. Condense it first.",
                );
              }
              memoryBytes = yield* botStore
                .writeMemory(proposal.botId, next)
                .pipe(Effect.mapError((cause) => error("Could not write the bot memory.", cause)));
            }
            const resolvedAt = DateTime.formatIso(yield* DateTime.now);
            const resolved: BotMemoryProposal = {
              ...proposal,
              status: "accepted",
              resolvedAt,
            };
            yield* store
              .write(resolved)
              .pipe(
                Effect.mapError((cause) => error("Could not update the memory proposal.", cause)),
              );
            return { proposal: resolved, memoryBytes } satisfies BotMemoryProposalAcceptResult;
          }),
        ),
    );

    const remove = Effect.fn("MemoryProvenanceService.delete")(
      (input: BotMemoryProposalDeleteInput) =>
        mutex.withPermits(1)(
          Effect.gen(function* () {
            const proposal = yield* store.find(input.proposalId as BotMemoryProposal["id"]);
            if (proposal === undefined) {
              return yield* error("Memory proposal not found.");
            }
            if (proposal.status !== "pending") {
              return yield* error("That memory proposal is already resolved.");
            }
            const resolvedAt = DateTime.formatIso(yield* DateTime.now);
            const resolved: BotMemoryProposal = {
              ...proposal,
              status: "deleted",
              resolvedAt,
            };
            yield* store
              .write(resolved)
              .pipe(
                Effect.mapError((cause) => error("Could not update the memory proposal.", cause)),
              );
            return { proposal: resolved } satisfies BotMemoryProposalDeleteResult;
          }),
        ),
    );

    return MemoryProvenanceService.of({
      list,
      subscribeList: (input) =>
        store.changes.pipe(
          Stream.mapEffect((current) =>
            withReplaceMemory(visible([...current.items.values()], input)),
          ),
        ),
      propose,
      accept,
      delete: remove,
    });
  }),
);
