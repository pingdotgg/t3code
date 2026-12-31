import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_MANAGED_POLICY } from "@t3tools/contracts/desktopBootstrap";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import { runCliWith } from "../binCli.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  makePersistedServerRuntimeState,
  PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { describeRunningServer } from "./policy.ts";

const encodeState = Schema.encodeEffect(Schema.fromJsonString(PersistedServerRuntimeState));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
  it.effect("tells whether the running server loaded the installed policy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const statePath = (yield* Path.Path).join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-show-" }),
        "server-runtime.json",
      );
      const loaded = (organization: string) =>
        ManagedPolicy.loadedPolicy({
          path: "/etc/t3code/policy.json",
          document: { schemaVersion: 1, organization },
        });
      const installed = yield* loaded("Example Corp");
      // A live server (this process) that loaded `managedPolicy`; undefined is an older server.
      const running = (managedPolicy: typeof installed | undefined, current = installed) =>
        Effect.gen(function* () {
          const state = yield* makePersistedServerRuntimeState({
            config: { host: undefined, devUrl: undefined },
            port: 3773,
            ...(managedPolicy === undefined ? {} : { managedPolicy }),
          });
          yield* fs.writeFileString(statePath, yield* encodeState(state));
          return yield* describeRunningServer(statePath, current);
        });

      assert.include(yield* describeRunningServer(statePath, installed), "No T3 Code server");
      assert.include(yield* running(installed), "loaded this policy.");
      assert.include(
        yield* running(yield* loaded("Other Corp")),
        "loaded Other Corp's policy from /etc/t3code/policy.json",
      );
      assert.include(yield* running(null), "loaded no policy. Restart T3 Code");
      assert.include(yield* running(installed, null), "Restart T3 Code to apply");
      assert.include(yield* running(null, null), "runs without a policy, as installed");
      assert.include(yield* running(undefined), "does not report which policy it loaded");
    }),
  );

  it.effect("check explains an invalid policy file and keeps its exit code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-check-" });
      const file = (yield* Path.Path).join(dir, "policy.json");
      yield* fs.writeFileString(file, '{ "schemaVersion": 1 }');

      const invalid = yield* runCliWith(["policy", "check", file]).pipe(Effect.flip);

      const printed = (yield* TestConsole.errorLines).join("\n");
      assert.include(printed, `T3 Code cannot use the managed policy at ${file}`);
      assert.include(printed, 'Missing key at ["organization"]');
      // Already printed, so the entry point does not log it again with a stack.
      assert.isFalse(Runtime.getErrorReported(invalid));
      assert.equal(Runtime.getErrorExitCode(invalid), SERVER_EXIT_CODE_MANAGED_POLICY);

      // The message does not say why a read failed, so that error is still logged with its cause.
      const unreadable = yield* runCliWith(["policy", "check", dir]).pipe(Effect.flip);
      assert.isTrue(Runtime.getErrorReported(unreadable));
      assert.equal(Runtime.getErrorExitCode(unreadable), SERVER_EXIT_CODE_MANAGED_POLICY);
    }).pipe(
      Effect.provide(Layer.mergeAll(NetService.layer, FetchHttpClient.layer, TestConsole.layer)),
    ),
  );
});
