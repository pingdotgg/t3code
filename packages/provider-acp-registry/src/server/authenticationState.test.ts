import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpRegistrySettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { AcpRequestError } from "effect-acp/errors";

import { makeAcpRegistryAuthenticationState } from "./authenticationState.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";

const settings = Schema.decodeSync(AcpRegistrySettings)({ agentId: "devin" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AcpRegistryRuntimeCoordinator.layer))(
  "ACP sign-in confirmation",
  (it) => {
    it.effect("restores explicit sign-in across driver recreation and server restart", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const input = {
          cacheDir,
          instanceId: ProviderInstanceId.make("acp_devin"),
          settings,
          environment: [],
          processEnvironment: { HOME: "/home/test" },
        };
        const first = yield* makeAcpRegistryAuthenticationState(input);
        assert.isFalse(yield* first.get);
        yield* first.set(true);
        const recreated = yield* makeAcpRegistryAuthenticationState({
          ...input,
          settings: { ...settings, customModels: ["new-model"] },
        });
        assert.isTrue(yield* recreated.get);
        const finishOldRead = yield* recreated.beginVerification("original");
        yield* recreated.set(false);
        const restarted = yield* makeAcpRegistryAuthenticationState(input);
        assert.isFalse(yield* restarted.get);
        yield* (yield* restarted.beginVerification("original"))("denied");
        yield* finishOldRead("readable");
        let attempts = 0;
        const reloaded = yield* makeAcpRegistryAuthenticationState(input).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (...args) =>
              Effect.suspend(() =>
                ++attempts === 1
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "Busy",
                        module: "FileSystem",
                        method: "readFile",
                      }),
                    )
                  : fs.readFileString(...args),
              ),
          }),
        );
        assert.equal(attempts, 2);
        assert.isTrue(reloaded.isSessionAccessDenied("original"));
      }),
    );

    it.effect(
      "does not carry confirmation to a different agent, method, executable, or credential environment",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const cacheDir = yield* fs.makeTempDirectoryScoped();
          const input = {
            cacheDir,
            instanceId: ProviderInstanceId.make("acp_devin"),
            settings,
            environment: [{ name: "DEVIN_TOKEN", value: "test-only-token", sensitive: true }],
            processEnvironment: { HOME: "/home/test" },
          };
          for (const change of [
            { settings: { ...settings, agentId: "other-agent" } },
            { settings: { ...settings, authMethodId: "enterprise" } },
            { settings: { ...settings, commandPath: "/other/devin" } },
            { environment: [{ name: "DEVIN_TOKEN", value: "different-token", sensitive: true }] },
            { processEnvironment: { HOME: "/home/other" } },
          ]) {
            const signedIn = yield* makeAcpRegistryAuthenticationState(input);
            yield* signedIn.set(true);
            const changed = yield* makeAcpRegistryAuthenticationState({ ...input, ...change });
            assert.isFalse(yield* changed.get);
            const restoredConfig = yield* makeAcpRegistryAuthenticationState(input);
            assert.isFalse(yield* restoredConfig.get);
          }
          for (const name of yield* fs.readDirectory(cacheDir)) {
            const contents = yield* fs.readFileString(`${cacheDir}/${name}`);
            assert.isFalse(contents.includes("test-only-token"));
            assert.isFalse(contents.includes("different-token"));
          }
        }),
    );

    it.effect("ignores damaged confirmation and keeps another instance independent", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const input = {
          cacheDir,
          instanceId: ProviderInstanceId.make("acp_devin"),
          settings,
          environment: [],
          processEnvironment: {},
        };
        const first = yield* makeAcpRegistryAuthenticationState(input);
        yield* first.set(true);
        const other = yield* makeAcpRegistryAuthenticationState({
          ...input,
          instanceId: ProviderInstanceId.make("acp_other"),
        });
        assert.isFalse(yield* other.get);
        for (const name of yield* fs.readDirectory(cacheDir)) {
          yield* fs.writeFileString(`${cacheDir}/${name}`, "invalid");
        }
        const restored = yield* makeAcpRegistryAuthenticationState(input);
        assert.isFalse(yield* restored.get);
      }),
    );

    it.effect("keeps denied sessions blocked until the provider instance credential changes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const restart = (credential: string, ambient: string, script = "agent-a.js") =>
          makeAcpRegistryAuthenticationState({
            cacheDir,
            instanceId: ProviderInstanceId.make("workspace"),
            settings: { ...settings, source: "local", commandPath: "node", commandArgs: [script] },
            environment: [{ name: "ACCESS_KEY", value: credential, sensitive: true }],
            processEnvironment: { ACCESS_KEY: credential, OTHER_TOKEN: ambient },
          });
        const first = yield* restart("revoked", "before");
        const stale = yield* first.beginVerification("original");
        yield* first.guardSessionAccess("prior", Effect.void, "/worktrees/prior", true);
        yield* first.guardSessionAccess("original", Effect.void, "/worktrees/original", true);
        assert.isUndefined(first.sessionDirectory("prior"));
        assert.equal(yield* first.recoveredSession, "original");
        assert.isTrue(yield* stale("denied"));
        yield* first
          .guardSessionAccess(
            "original",
            Effect.fail(
              new AcpRequestError({
                method: "session/load",
                code: -32000,
                errorMessage: "Revoked",
              }),
            ),
            "/worktrees/original",
          )
          .pipe(Effect.ignore);
        const unchanged = yield* restart("revoked", "after");
        assert.isFalse(
          yield* Effect.isSuccess(unchanged.guardSessionAccess("original", Effect.void)),
        );
        const changed = yield* restart("replacement", "after");
        assert.equal(changed.sessionDirectory("original"), "/worktrees/original");
        assert.equal(changed.sessionDirectory("original", "/worktrees/moved"), "/worktrees/moved");
        assert.isFalse(changed.canSendToSession("original"));
        assert.isTrue(changed.canSendToSession("unrelated"));
        assert.isTrue(yield* changed.usePassiveStatusCheck);
        assert.isTrue(yield* changed.usePassiveStatusCheck);
        yield* changed
          .guardSessionAccess(
            "restricted",
            (yield* changed.beginVerification("original"))("readable").pipe(
              Effect.andThen(
                Effect.fail(
                  new AcpRequestError({
                    method: "session/load",
                    code: -32000,
                    errorMessage: "Access denied",
                  }),
                ),
              ),
            ),
          )
          .pipe(Effect.ignore);
        yield* changed.set(true);
        const signedIn = yield* restart("replacement", "after");
        assert.deepEqual(yield* signedIn.recoverySessionIds, ["restricted"]);
        assert.isTrue(signedIn.isSessionAccessDenied("restricted"));
        assert.isFalse(signedIn.isSessionAccessDenied("original"));
        const earlier = yield* signedIn.beginVerification("original");
        const later = yield* signedIn.beginVerification("original");
        assert.isTrue(yield* later("readable"));
        assert.isTrue(yield* earlier("denied"));
        const current = yield* restart("replacement", "after");
        assert.isFalse(current.isSessionAccessDenied("original"));
        const beforeDenial = yield* current.beginVerification("original");
        yield* current
          .guardSessionAccess(
            "original",
            Effect.fail(
              new AcpRequestError({
                method: "session/load",
                code: -32000,
                errorMessage: "Access revoked",
              }),
            ),
          )
          .pipe(Effect.ignore);
        assert.isFalse(yield* beforeDenial("readable"));
        const revoked = yield* restart("replacement", "after");
        assert.isTrue(revoked.isSessionAccessDenied("original"));
        yield* revoked.forgetSession("original");
        const remaining = yield* restart("replacement", "after");
        assert.isUndefined(yield* remaining.recoveredSession);
        const staleDenial = yield* remaining.beginVerification("restricted");
        yield* (yield* remaining.beginVerification("restricted"))("missing");
        assert.isFalse(yield* staleDenial("readable"));
        const afterMissing = yield* restart("replacement", "after");
        assert.deepEqual(yield* afterMissing.recoverySessionIds, []);
        assert.isFalse(afterMissing.canSendToSession("restricted"));
        yield* (yield* afterMissing.beginVerification("restricted"))("readable");
        assert.isTrue(afterMissing.canSendToSession("restricted"));
        yield* afterMissing.forgetSession("restricted");
        const afterDeletion = yield* restart("replacement", "after");
        assert.deepEqual(yield* afterDeletion.recoverySessionIds, []);
        assert.isFalse(afterDeletion.isSessionAccessDenied("restricted"));
        assert.isFalse(afterDeletion.isSessionAccessDenied("original"));
        assert.isTrue(yield* afterDeletion.usePassiveStatusCheck);
        assert.isTrue(
          yield* Effect.isSuccess(afterDeletion.guardSessionAccess("original", Effect.void)),
        );
        yield* (yield* afterDeletion.beginVerification("restricted"))("denied");
        const other = yield* restart("replacement", "after", "agent-b.js");
        assert.isTrue(yield* other.usePassiveStatusCheck);
        assert.isFalse(yield* other.usePassiveStatusCheck);
      }),
    );
  },
);
