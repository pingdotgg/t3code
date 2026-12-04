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
      const privateToken = path.join(profile, "antigravity-acp", "antigravity-oauth-token");
      yield* fs.makeDirectory(path.dirname(privateToken), { recursive: true });
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(privateToken, "private-token");
      const executable = path.join(root, "agy");
      const script = `#!/bin/sh\nif [ -n "$AGY_ACP_FORCE_FILE_STORAGE" ]; then\n[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = private-token ] || exit 9\nfraction=0.75\nelse\n[ -z "$SSH_CONNECTION" ] || exit 8\n[ ! -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] || exit 7\nfraction=0.25\nfi\nprintf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"id":"weekly","window":"weekly","remaining_fraction":%s}]}]}}}' "$fraction"\n`;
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
      expect(yield* fs.readFileString(privateToken)).toBe("private-token");
      yield* usage.clear;
      expect(yield* fs.exists(path.join(home, ".gemini"))).toBe(false);
      yield* Ref.set(own, true);
      yield* fs.writeFileString(
        executable,
        "#!/bin/sh\necho 'Error: Please sign in to view account usage.' >&2\nexit 1\n",
      );
      expect((yield* usage.probe).unavailable?.message).toBe(
        "Sign in with Google to see Antigravity limits.",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
