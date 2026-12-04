import { readOwnAgyUsage } from "./ownAgyUsage.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";

it.effect(
  "the source switch polls own agy with a disabled provider, removes its source when off, and never enables the provider",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-own-agy-source-" });
      yield* fs.writeFileString(
        path.join(home, "agy"),
        `#!/bin/sh\n[ -z "$AGY_ACP_FORCE_FILE_STORAGE" ] || exit 7\n[ -z "$SSH_CONNECTION" ] || exit 8\nprintf '%s' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"weekly","window":"weekly","remaining_fraction":0.25}]}]}}}'\n`,
      );
      yield* fs.chmod(path.join(home, "agy"), 0o755);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const sources = yield* UsageLimitSources.make;
        yield* sources.refresh;
        const current = yield* sources.current;
        expect(current).toHaveLength(1);
        expect(current[0]).toMatchObject({
          kind: "agy",
          accounts: [],
          ownAgyUsage: { windows: [{ usedPercent: 75 }] },
        });
        expect(
          (yield* settings.getSettings).providerInstances[ProviderInstanceId.make("antigravity")]
            ?.enabled,
        ).toBe(false);
        yield* settings.updateSettings({ mtalkUsageOwnAgySignIn: false });
        yield* sources.refresh;
        expect(yield* sources.current).toEqual([]);
        expect(
          (yield* settings.getSettings).providerInstances[ProviderInstanceId.make("antigravity")]
            ?.enabled,
        ).toBe(false);
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { PATH: `${home}:/usr/bin:/bin` }),
        Effect.provide(
          ServerSettings.layerTest({
            mtalkUsageOwnAgySignIn: true,
            providerInstances: {
              [ProviderInstanceId.make("antigravity")]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: false,
              },
            },
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Unexpected HTTP request")),
        ),
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
      ]),
    ),
);

it.effect("reports a missing own CLI without claiming another profile needs sign-in", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-no-agy-" });
    const snapshot = yield* readOwnAgyUsage().pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { PATH: home }),
    );
    expect(snapshot.error).toBe("Antigravity CLI (agy) was not found on PATH.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
