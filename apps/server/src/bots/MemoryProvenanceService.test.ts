import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  Bot,
  BotError,
  BotId,
  BotMemoryProposalError,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BotStore, layer as liveBotStoreLayer } from "./BotStore.ts";
import {
  layer as memoryProvenanceLayer,
  MemoryProvenanceService,
} from "./MemoryProvenanceService.ts";

const decodeBot = Schema.decodeUnknownSync(Bot);

const plannerBot = decodeBot({
  id: "planner",
  name: "Planner",
  role: "Plans work",
  enabled: true,
  projectId: "project-1",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "claude", model: "claude-opus-4-6" },
  approvalMode: "full",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  soulBytes: 4,
  threadTag: "bot:planner",
});

const proposeInput = {
  botId: BotId.make("planner"),
  projectId: ProjectId.make("project-1"),
  mode: "append" as const,
  category: "lesson" as const,
  text: "Ask before posting externally.",
  provenance: {
    threadId: ThreadId.make("thread-1"),
    runId: "run-1",
    fromUntrustedInput: false,
  },
};

const withService = (
  enabled: boolean,
  body: (
    service: MemoryProvenanceService["Service"],
    store: BotStore["Service"],
    fs: FileSystem.FileSystem,
    baseDir: string,
  ) => Effect.Effect<void, BotError | BotMemoryProposalError>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-memory-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const botStoreLayer = liveBotStoreLayer.pipe(Layer.provideMerge(configLayer));
    const settingsMock = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botMemoryProvenanceEnabled: enabled,
      }),
    });
    const serviceLayer = memoryProvenanceLayer.pipe(
      Layer.provide(Layer.mergeAll(botStoreLayer, settingsMock)),
    );
    yield* Effect.gen(function* () {
      const service = yield* MemoryProvenanceService;
      const store = yield* BotStore;
      yield* store.write(plannerBot);
      yield* body(service, store, fs, baseDir);
    }).pipe(Effect.provide(Layer.mergeAll(serviceLayer, botStoreLayer)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const memoryOf = (store: BotStore["Service"]) =>
  store.get(BotId.make("planner")).pipe(Effect.map(({ memory }) => memory));

it.effect("propose rejects and writes nothing when the flag is off", () =>
  withService(false, (service, store) =>
    Effect.gen(function* () {
      const result = yield* service.propose(proposeInput).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* service.list({})).proposals).toHaveLength(0);
      expect(yield* memoryOf(store)).toBe("");
    }),
  ),
);

it.effect("propose creates a pending proposal citing the thread and run", () =>
  withService(true, (service, store) =>
    Effect.gen(function* () {
      const proposal = yield* service.propose(proposeInput);
      expect(proposal.status).toBe("pending");
      expect(proposal.provenance.threadId).toBe("thread-1");
      expect(proposal.provenance.runId).toBe("run-1");
      expect(proposal.provenance.fromUntrustedInput).toBe(false);
      // Nothing lands in MEMORY.md or SOUL.md until a human accepts.
      expect(yield* memoryOf(store)).toBe("");
      const { soul } = yield* store.get(BotId.make("planner"));
      expect(soul).toBe("");
    }),
  ),
);

it.effect(
  "accept writes MEMORY.md with the citation, never SOUL.md, and a second accept is an idempotent no-op",
  () =>
    withService(true, (service, store) =>
      Effect.gen(function* () {
        const proposal = yield* service.propose(proposeInput);
        const accepted = yield* service.accept({ proposalId: proposal.id });
        expect(accepted.proposal.status).toBe("accepted");
        expect(accepted.proposal.resolvedAt).not.toBeNull();
        const memory = yield* memoryOf(store);
        expect(memory).toBe("Ask before posting externally. (source: thread thread-1, run run-1)");
        expect(accepted.memoryBytes).toBe(Buffer.byteLength(memory, "utf8"));
        const { soul } = yield* store.get(BotId.make("planner"));
        expect(soul).toBe("");
        // A retried accept (double-click, retried request) succeeds without
        // appending the text a second time.
        const again = yield* service.accept({ proposalId: proposal.id });
        expect(again.proposal.status).toBe("accepted");
        expect(yield* memoryOf(store)).toBe(memory);
      }),
    ),
);

it.effect("accept appends to an existing memory with a blank line", () =>
  withService(true, (service, store) =>
    Effect.gen(function* () {
      yield* store.writeMemory(BotId.make("planner"), "Existing note.");
      const proposal = yield* service.propose(proposeInput);
      yield* service.accept({ proposalId: proposal.id });
      expect(yield* memoryOf(store)).toBe(
        "Existing note.\n\nAsk before posting externally. (source: thread thread-1, run run-1)",
      );
    }),
  ),
);

it.effect("accept refuses when the memory would pass the 16 KB cap", () =>
  withService(true, (service, store) =>
    Effect.gen(function* () {
      yield* store.writeMemory(BotId.make("planner"), "x".repeat(15_950));
      const proposal = yield* service.propose(proposeInput);
      const result = yield* service.accept({ proposalId: proposal.id }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      // Nothing half-written, and the proposal stays pending for a retry after condensing.
      expect(yield* memoryOf(store)).toBe("x".repeat(15_950));
      const { proposals } = yield* service.list({});
      expect(proposals[0]?.status).toBe("pending");
    }),
  ),
);

it.effect("delete marks the proposal deleted without touching memory and blocks accept", () =>
  withService(true, (service, store) =>
    Effect.gen(function* () {
      const proposal = yield* service.propose(proposeInput);
      const deleted = yield* service.delete({ proposalId: proposal.id });
      expect(deleted.proposal.status).toBe("deleted");
      expect(yield* memoryOf(store)).toBe("");
      const accepted = yield* service.accept({ proposalId: proposal.id }).pipe(Effect.result);
      expect(accepted._tag).toBe("Failure");
    }),
  ),
);

it.effect("the untrusted-input flag survives on the stored proposal", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      yield* service.propose({
        ...proposeInput,
        provenance: { ...proposeInput.provenance, fromUntrustedInput: true },
      });
      const { proposals } = yield* service.list({});
      expect(proposals[0]?.provenance.fromUntrustedInput).toBe(true);
      // Resolved proposals hide by default and show with includeResolved.
      yield* service.delete({ proposalId: proposals[0]!.id });
      expect((yield* service.list({})).proposals).toHaveLength(0);
      expect((yield* service.list({ includeResolved: true })).proposals).toHaveLength(1);
    }),
  ),
);
