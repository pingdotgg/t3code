import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Config from "../config.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Memory from "./AiMemoryService.ts";

it.live("revalidates memory identity, protects artifacts and rejects a concurrent edit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ak-memory-" }));
    const config = yield* Config.ServerConfig;
    const memory = path.join(home, ".codex/memories/design/note.md");
    const artifact = path.join(
      config.stateDir,
      "providers/antigravity/demo/antigravity-acp/brain/thread/task.md",
    );
    const privateFile = path.join(home, ".claude/settings.json");
    for (const file of [memory, artifact, privateFile]) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, "original");
    }
    yield* fs.utimes(memory, 1, 1);
    yield* Effect.gen(function* () {
      const service = yield* Memory.AiMemoryService;
      const result = yield* service.list({});
      expect(result.entries).toHaveLength(2);
      const { id } = result.entries.find((e) => e.source === "codex")!;
      const original = yield* service.read({ id });
      const saved = yield* service.write({
        id,
        expectedMtimeMs: original.mtimeMs,
        content: "saved",
      });
      expect(saved.content).toBe("saved");
      expect(
        yield* Effect.isFailure(
          service.write({ id, expectedMtimeMs: original.mtimeMs, content: "stale" }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(service.delete({ id, expectedMtimeMs: original.mtimeMs })),
      ).toBe(true);
      const task = yield* service.read({ id: result.entries.find((e) => !e.editable)!.id });
      expect(
        yield* Effect.isFailure(
          service.delete({ id: task.entry.id, expectedMtimeMs: task.mtimeMs }),
        ),
      ).toBe(true);
      yield* service.delete({ id, expectedMtimeMs: saved.mtimeMs });
      expect(yield* fs.exists(memory)).toBe(false);
      if (symlinksSupported) {
        yield* fs.symlink(privateFile, memory);
        expect(yield* Effect.isFailure(service.read({ id }))).toBe(true);
        expect(
          yield* Effect.isFailure(
            service.write({ id, expectedMtimeMs: saved.mtimeMs, content: "overwrite" }),
          ),
        ).toBe(true);
      }
      expect(yield* fs.readFileString(privateFile)).toBe("original");
    }).pipe(Effect.provide(Memory.layer), Effect.provideService(HostProcess.HomeDirectory, home));
  }).pipe(Effect.scoped, Effect.provide(McpToolkitSupport.makeMcpTestBaseLayer())),
);
