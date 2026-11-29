import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BOT_CREDENTIAL_FILE_MODE } from "./constants.ts";
import { writeBotCredentialFile } from "./credentials.ts";

it.layer(NodeServices.layer)("writeBotCredentialFile", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "writes credentials atomically with owner-only permissions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-credential-" });
        const filePath = path.join(root, "credential.json");

        yield* writeBotCredentialFile({ filePath, contents: '{"token":"redacted"}' });

        assert.strictEqual(yield* fileSystem.readFileString(filePath), '{"token":"redacted"}');
        assert.strictEqual(
          (yield* fileSystem.stat(filePath)).mode & 0o777,
          BOT_CREDENTIAL_FILE_MODE,
        );
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "tightens permissions when replacing a broadly readable file",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-credential-" });
        const filePath = path.join(root, "credential.json");
        yield* fileSystem.writeFileString(filePath, "old");
        yield* fileSystem.chmod(filePath, 0o644);

        yield* writeBotCredentialFile({ filePath, contents: "new" });

        assert.strictEqual(yield* fileSystem.readFileString(filePath), "new");
        assert.strictEqual(
          (yield* fileSystem.stat(filePath)).mode & 0o777,
          BOT_CREDENTIAL_FILE_MODE,
        );
      }),
  );
});
