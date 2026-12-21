import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { restoreLegacyService } from "./DesktopLegacyServiceRestore.ts";
import { RESTORE_SERVICE_MARKER } from "./LegacyInstallMigration.ts";

const withHome = <A, E, R>(run: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* run(yield* fs.makeTempDirectoryScoped());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("restoreLegacyService", () => {
  it.effect("reinstalls the service once, only when the migration removed the old one", () =>
    withHome((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const marker = (yield* Path.Path).join(baseDir, RESTORE_SERVICE_MARKER);
        let installs = 0;
        const installService = Effect.sync(() => {
          installs += 1;
          return true;
        });

        assert.equal(yield* restoreLegacyService({ baseDir, installService }), "none");
        assert.equal(installs, 0);

        yield* fs.writeFileString(marker, "");
        assert.equal(yield* restoreLegacyService({ baseDir, installService }), "restored");
        assert.equal(installs, 1);
        assert.isFalse(yield* fs.exists(marker));

        assert.equal(yield* restoreLegacyService({ baseDir, installService }), "none");
        assert.equal(installs, 1);
      }),
    ),
  );

  it.effect("keeps the marker when the install fails, so the next launch retries", () =>
    withHome((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const marker = (yield* Path.Path).join(baseDir, RESTORE_SERVICE_MARKER);
        yield* fs.writeFileString(marker, "");
        const result = yield* restoreLegacyService({
          baseDir,
          installService: Effect.succeed(false),
        });
        assert.equal(result, "failed");
        assert.isTrue(yield* fs.exists(marker));
      }),
    ),
  );
});
