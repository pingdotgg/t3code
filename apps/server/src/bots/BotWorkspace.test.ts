import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BotWorkspace from "./BotWorkspace.ts";

const botsProjectId = ProjectId.make("project-bots");
const botId = BotId.make("bot:0f9c2d1e-aaaa-bbbb-cccc-1234abcd5678");

const withWorkspace = <A, E>(
  body: (input: {
    readonly workspace: BotWorkspace.BotWorkspace["Service"];
    readonly baseDir: string;
    readonly bootstraps: Ref.Ref<number>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bots-" });
    const bootstraps = yield* Ref.make(0);
    const projects = Layer.mock(ProjectService.ProjectService)({
      bootstrap: (input) =>
        Ref.getAndUpdate(bootstraps, (count) => count + 1).pipe(
          Effect.map((count) => {
            assert.strictEqual(input.title, "Bots");
            return { project: { id: botsProjectId }, created: count === 0 } as never;
          }),
        ),
      update: () => Effect.succeed({} as never),
    });
    const workspace = yield* BotWorkspace.BotWorkspace.pipe(
      Effect.provide(
        BotWorkspace.layer.pipe(
          Layer.provide(
            Layer.mergeAll(projects, ServerConfig.layerTest(baseDir, baseDir), NodeCrypto.layer),
          ),
        ),
      ),
    );
    return yield* body({ workspace, baseDir, bootstraps });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("gives a bot its own seeded brain folder under the bots project", () =>
  withWorkspace(({ workspace, baseDir }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const brain = yield* workspace.ensureBrainFolder({
        botId,
        name: "Café Helper!",
        kind: "team",
      });
      assert.strictEqual(brain.projectId, botsProjectId);
      assert.strictEqual(brain.brainPath, path.join(baseDir, "bots", "cafe-helper-abcd5678"));
      assert.isTrue(BotWorkspace.isBrainPath(brain.brainPath, baseDir, path));
      assert.isFalse(BotWorkspace.isBrainPath(path.join(baseDir, "bots"), baseDir, path));
      for (const file of [
        "AGENTS.md",
        "BRAIN.md",
        "MEMORY.md",
        "notes/README.md",
        "journal/README.md",
        "scratch/README.md",
      ]) {
        assert.isTrue(yield* fileSystem.exists(path.join(brain.brainPath, file)), file);
      }
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(brain.brainPath, "MEMORY.md")),
        "# Memory\n\n## Who I am\n\n## What matters now\n",
      );
      const agents = yield* fileSystem.readFileString(path.join(brain.brainPath, "AGENTS.md"));
      assert.isTrue(agents.startsWith("# Café Helper!\n"));
      assert.include(agents, "You are Café Helper!, a team bot in The Hub.");
      assert.include(agents, "## Standing Mission & Working Preferences");
      assert.include(agents, "Do not copy or duplicate the standing mission here");
      assert.include(agents, "## First-Time Onboarding");
      assert.include(agents, "Truly Free (Truly Free Home)");
      assert.include(agents, "never store mutable identity or account snapshots");
      assert.notInclude(agents, "privateForOwner");
      assert.include(agents, "introduce yourself as Café Helper!");
      const brainDoc = yield* fileSystem.readFileString(path.join(brain.brainPath, "BRAIN.md"));
      assert.include(brainDoc, "mutable identity/profile snapshots");
      const unbriefed = yield* fileSystem.readFileString(
        path.join(
          (yield* workspace.ensureBrainFolder({
            botId: BotId.make("bot:0f9c2d1e-aaaa-bbbb-cccc-0000ffff0000"),
            name: "Scout",
          })).brainPath,
          "AGENTS.md",
        ),
      );
      assert.include(unbriefed, "You are Scout, a personal bot in The Hub.");
      assert.include(unbriefed, "confirmed working preferences");
    }),
  ),
);

it.effect("keeps a renamed bot's folder and never overwrites what it wrote", () =>
  withWorkspace(({ workspace }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* workspace.ensureBrainFolder({ botId, name: "Helper" });
      const memory = path.join(first.brainPath, "MEMORY.md");
      yield* fileSystem.writeFileString(memory, "# Memory\n\nLikes tea.\n");
      const agents = path.join(first.brainPath, "AGENTS.md");
      yield* fileSystem.writeFileString(agents, "# Helper\n\nMy own rules.\n");
      yield* fileSystem.remove(path.join(first.brainPath, "journal"), { recursive: true });
      const renamed = yield* workspace.ensureBrainFolder({
        botId,
        name: "Renamed",
        existingPath: first.brainPath,
      });
      assert.strictEqual(renamed.brainPath, first.brainPath);
      assert.strictEqual(yield* fileSystem.readFileString(memory), "# Memory\n\nLikes tea.\n");
      assert.strictEqual(yield* fileSystem.readFileString(agents), "# Helper\n\nMy own rules.\n");
      assert.isTrue(
        yield* fileSystem.exists(path.join(first.brainPath, "journal", "README.md")),
        "a removed seed folder comes back",
      );
      // A folder outside the bots root is not a brain to keep.
      const moved = yield* workspace.ensureBrainFolder({
        botId,
        name: "Renamed",
        existingPath: "/somewhere/else",
      });
      assert.strictEqual(path.basename(moved.brainPath), "renamed-abcd5678");
    }),
  ),
);

it.effect("names each bot's own browser profile from its id", () =>
  Effect.sync(() => {
    assert.strictEqual(BotWorkspace.botBrowserProfileId(botId), "bot-abcd5678");
  }),
);

it.effect("lists, reads and writes brain files, tiered, and never outside the brain", () =>
  withWorkspace(({ workspace, baseDir }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { brainPath } = yield* workspace.ensureBrainFolder({ botId, name: "Helper" });

      const written = yield* BotWorkspace.writeBrainFile(
        brainPath,
        "notes\\deep/plan.md",
        "# Plan\n",
      );
      assert.strictEqual(written.path, "notes/deep/plan.md");
      assert.strictEqual(written.sizeBytes, 7);
      const read = yield* BotWorkspace.readBrainFile(brainPath, "./notes/deep/plan.md");
      assert.deepInclude(read, { tier: "notes", alwaysInContext: false, content: "# Plan\n" });

      const files = yield* BotWorkspace.listBrainFiles(brainPath);
      assert.deepStrictEqual(
        files.map((file) => [file.path, file.tier, file.alwaysInContext]),
        [
          ["AGENTS.md", "core", true],
          ["MEMORY.md", "core", true],
          ["BRAIN.md", "core", false],
          ["notes/deep/plan.md", "notes", false],
          ["notes/README.md", "notes", false],
          ["journal/README.md", "journal", false],
          ["scratch/README.md", "scratch", false],
        ],
      );

      const outside = path.join(baseDir, "outside");
      yield* fileSystem.makeDirectory(outside);
      yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "nope");
      yield* fileSystem.symlink(outside, path.join(brainPath, "notes", "escape"));
      for (const bad of [
        "",
        "/etc/passwd",
        "C:\\x",
        "../outside/secret.txt",
        "notes/../../x",
        "a\0b",
      ]) {
        const error = yield* BotWorkspace.readBrainFile(brainPath, bad).pipe(Effect.flip);
        assert.strictEqual(error._tag, "BotBrainPathError", bad);
      }
      const escaped = yield* BotWorkspace.readBrainFile(brainPath, "notes/escape/secret.txt").pipe(
        Effect.flip,
      );
      assert.deepInclude(escaped, { _tag: "BotBrainPathError", reason: "outside" });
      const escapedWrite = yield* BotWorkspace.writeBrainFile(
        brainPath,
        "notes/escape/new/file.md",
        "x",
      ).pipe(Effect.flip);
      assert.deepInclude(escapedWrite, { _tag: "BotBrainPathError", reason: "outside" });
      assert.isFalse(yield* fileSystem.exists(path.join(outside, "new")));
      assert.notInclude(
        (yield* BotWorkspace.listBrainFiles(brainPath)).map((file) => file.path),
        "notes/escape/secret.txt",
      );
      assert.isTrue(
        yield* BotWorkspace.resolveInsideBrain(brainPath, path.join(brainPath, "MEMORY.md")).pipe(
          Effect.map((real) => real !== undefined),
        ),
      );
      assert.isUndefined(yield* BotWorkspace.resolveInsideBrain(brainPath, brainPath));
    }),
  ),
);

it.effect("injects core memory only once it holds more than the seed's headings", () =>
  withWorkspace(({ workspace }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { brainPath } = yield* workspace.ensureBrainFolder({ botId, name: "Helper" });
      assert.isNull(yield* BotWorkspace.readCoreMemorySnapshot(brainPath));
      const memory = path.join(brainPath, "MEMORY.md");
      yield* fileSystem.writeFileString(memory, "# Memory\n\n- Likes tea.\n\n");
      assert.strictEqual(
        yield* BotWorkspace.readCoreMemorySnapshot(brainPath),
        "# Memory\n\n- Likes tea.",
      );
      yield* fileSystem.writeFileString(memory, "é".repeat(BotWorkspace.CORE_MEMORY_MAX_BYTES));
      const cut = (yield* BotWorkspace.readCoreMemorySnapshot(brainPath)) ?? "";
      assert.isTrue(cut.endsWith("\n…(truncated)"));
      assert.strictEqual(
        cut.replace("\n…(truncated)", ""),
        "é".repeat(BotWorkspace.CORE_MEMORY_MAX_BYTES / 2),
      );
      yield* fileSystem.remove(memory);
      assert.isNull(yield* BotWorkspace.readCoreMemorySnapshot(brainPath));

      const agents = path.join(brainPath, "AGENTS.md");
      assert.isTrue(
        ((yield* BotWorkspace.readCoreAgentsSnapshot(brainPath)) ?? "").startsWith("# Helper"),
      );
      yield* fileSystem.writeFileString(agents, "  \n");
      assert.isNull(yield* BotWorkspace.readCoreAgentsSnapshot(brainPath));
      yield* fileSystem.writeFileString(
        agents,
        "x".repeat(BotWorkspace.CORE_MEMORY_MAX_BYTES + 10),
      );
      assert.isTrue(
        ((yield* BotWorkspace.readCoreAgentsSnapshot(brainPath)) ?? "").endsWith("\n…(truncated)"),
      );
      yield* fileSystem.remove(agents);
      assert.isNull(yield* BotWorkspace.readCoreAgentsSnapshot(brainPath));
    }),
  ),
);

it.effect("prunes expired scratch files but keeps its README and fresh files", () =>
  withWorkspace(({ workspace }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { brainPath } = yield* workspace.ensureBrainFolder({ botId, name: "Helper" });
      const scratch = path.join(brainPath, "scratch");
      yield* fileSystem.writeFileString(path.join(scratch, "old.txt"), "old");
      yield* fileSystem.makeDirectory(path.join(scratch, "dir"));
      const written = Option.getOrThrow(
        (yield* fileSystem.stat(path.join(scratch, "old.txt"))).mtime,
      ).getTime();
      yield* TestClock.setTime(written + 60_000);
      yield* BotWorkspace.pruneScratch(brainPath);
      assert.isTrue(yield* fileSystem.exists(path.join(scratch, "old.txt")), "still fresh");
      yield* TestClock.setTime(written + BotWorkspace.SCRATCH_MAX_AGE_MS + 60_000);
      yield* BotWorkspace.pruneScratch(brainPath);
      assert.isFalse(yield* fileSystem.exists(path.join(scratch, "old.txt")));
      assert.isTrue(yield* fileSystem.exists(path.join(scratch, "README.md")));
      assert.isTrue(yield* fileSystem.exists(path.join(scratch, "dir")));
      yield* BotWorkspace.pruneScratch(path.join(brainPath, "missing"));
    }),
  ),
);

it("describes only enabled ways to automate and delegate work", () => {
  const all = BotWorkspace.operatingGuide(() => true, "personal");
  assert.include(all, "bot_routines");
  assert.include(all, "delegate_task");
  assert.include(all, "privateForOwner=true");
  assert.include(all, "Never transfer credentials");
  const team = BotWorkspace.operatingGuide(() => true, "team");
  assert.notInclude(team, "t3_environment_links");
  const limited = BotWorkspace.operatingGuide(() => false, "personal");
  assert.include(limited, "Truly Free");
  assert.notInclude(limited, "delegate_task");
  assert.notInclude(limited, "bot_routines");
  assert.notInclude(limited, "t3_project_list");
});

it("adapts first-turn onboarding to known mission details without duplicating or storing live identity", () => {
  const briefed = BotWorkspace.onboardingMessage("Sevro", { kind: "personal", hasMission: true });
  assert.include(briefed, "introduce yourself warmly as Sevro");
  assert.include(briefed, "do not ask what your role is");
  assert.include(briefed, "Ask only for missing context or working preferences");
  assert.include(briefed, "do not duplicate or overwrite it in brain files");
  assert.include(briefed, "Never store live profiles");
  assert.notInclude(briefed, "shared brain files");

  const unbriefed = BotWorkspace.onboardingMessage("Scout", { kind: "team", hasMission: false });
  assert.include(unbriefed, "has not written standing instructions yet");
  assert.include(unbriefed, "Ask simply what they want you to focus on first");
  assert.include(unbriefed, "Keep private requester details out of shared brain files");
});
