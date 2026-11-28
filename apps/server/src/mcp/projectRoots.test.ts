import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { assertInsideProjectRoots } from "./projectRoots.ts";

const HOME = "/home/someone";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-project-roots-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("assertInsideProjectRoots", () => {
  it.effect("allows folders inside a project root and refuses the rest", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const outcome = (requested: string) =>
        assertInsideProjectRoots(requested, "workspaceRoot").pipe(
          Effect.as("allowed" as const),
          Effect.catch(() => Effect.succeed("refused" as const)),
          Effect.provideService(HostProcess.HomeDirectory, HOME),
        );
      expect(yield* outcome("~/Documents/Projects/app")).toBe("allowed");
      expect(yield* outcome(`${HOME}/Documents/Projects/gerrit-nils/app`)).toBe("allowed");
      expect(yield* outcome("~/.claude/skills")).toBe("allowed");
      expect(yield* outcome(path.join(config.worktreesDir, "app-topic"))).toBe("allowed");
      expect(yield* outcome(path.join(config.baseDir, "scratch", "draft"))).toBe("allowed");

      expect(yield* outcome("/")).toBe("refused");
      expect(yield* outcome(HOME)).toBe("refused");
      expect(yield* outcome("~")).toBe("refused");
      expect(yield* outcome("/etc")).toBe("refused");
      expect(yield* outcome("~/.ssh")).toBe("refused");
      expect(yield* outcome("~/Documents/Projects")).toBe("refused");
      expect(yield* outcome("~/Documents/Projects/../../.ssh")).toBe("refused");
    }).pipe(Effect.provide(layer)),
  );
});
