import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { NO_CONTROL_PLANE_MESSAGE, SandboxService } from "./SandboxService.ts";

// No process spawner is provided: the service cannot start `sbx`, only ask a control plane.
it.layer(SandboxService.layer.pipe(Layer.provide(NodeCrypto.layer)))(
  "SandboxService without a control plane",
  (it) => {
    it.effect("shows no sandboxes, and fails every action with where to set one", () =>
      Effect.gen(function* () {
        const sandbox = yield* SandboxService;

        const status = yield* sandbox.status({});
        assert.equal(status.available, false);
        assert.equal(status.error, null);
        assert.deepEqual(status.sandboxes, []);

        const failures = [
          yield* sandbox.ensure({ mode: "new" }).pipe(Stream.runCollect, Effect.flip),
          yield* sandbox.sleep({ name: "api-dev" }).pipe(Effect.flip),
          yield* sandbox.remove({ name: "api-dev" }).pipe(Effect.flip),
          yield* sandbox.profileSettings({ profile: "dev" }).pipe(Effect.flip),
          yield* sandbox
            .setProfileSetting({ profile: "dev", setting: "s3.account", value: "a@b.c" })
            .pipe(Effect.flip),
          yield* sandbox.createProfile({ name: "dev" }).pipe(Effect.flip),
          yield* sandbox.removeProfile({ name: "dev" }).pipe(Effect.flip),
          yield* sandbox.team({}).pipe(Effect.flip),
          yield* sandbox.addTeamMember({ email: "a@b.c" }).pipe(Effect.flip),
          yield* sandbox.removeTeamMember({ email: "a@b.c" }).pipe(Effect.flip),
        ];
        for (const failure of failures) assert.equal(failure.message, NO_CONTROL_PLANE_MESSAGE);
      }),
    );
  },
);
