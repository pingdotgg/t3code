import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { makeAntigravityUsageProbe } from "../../provider/antigravityUsageLimits.ts";

it.effect(
  "switches the quota probe between this Mac's own sign-in and its private home without changing either credential",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-agy-home-" });
      const home = path.join(root, "owner");
      const profile = path.join(root, "instance");
      const ownToken = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      const privateToken = path.join(profile, "antigravity-acp", "antigravity-oauth-token");
      for (const [location, token] of [
        [ownToken, "own-token"],
        [privateToken, "private-token"],
      ] as const) {
        yield* fs.makeDirectory(path.dirname(location), { recursive: true });
        yield* fs.writeFileString(location, token);
      }
      const executable = path.join(root, "agy");
      const script = `#!/bin/sh\ntoken=$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")\nif [ "$token" = own-token ]; then fraction=0.25; else fraction=0.75; fi\nprintf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"id":"weekly","window":"weekly","remaining_fraction":%s}]}]}}}' "$fraction"\n`;
      yield* fs.writeFileString(executable, script);
      yield* fs.chmod(executable, 0o755);
      const own = yield* Ref.make(false);
      const usage = yield* makeAntigravityUsageProbe({
        profileDirectory: profile,
        authMethod: "oauth-personal",
        environment: { PATH: "/usr/bin:/bin" },
        executable: Effect.succeed({ executablePath: executable, version: "1.5.22" }),
        useOwnSignIn: Ref.get(own),
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
      );
      expect((yield* usage.probe).windows[0]?.usedPercent).toBe(25);
      yield* Ref.set(own, true);
      expect((yield* usage.probe).windows[0]?.usedPercent).toBe(75);
      yield* Ref.set(own, false);
      expect((yield* usage.probe).windows[0]?.usedPercent).toBe(25);
      expect(yield* fs.readFileString(ownToken)).toBe("own-token");
      expect(yield* fs.readFileString(privateToken)).toBe("private-token");
      yield* usage.clear;
      expect(yield* fs.exists(ownToken)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
