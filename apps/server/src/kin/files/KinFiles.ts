import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import { build, type FilesRoots } from "./core.ts";
import { KinDocMirror } from "./docMirror.ts";
import { withUpkeep } from "./upkeep.ts";

export { ASK_OWNER, diskMessage, type FilesActor, OUTSIDE_FILES } from "./core.ts";

/** Lists, opens and changes the company's files, deciding every item from stored rows. */
export class KinFiles extends Context.Service<KinFiles, ReturnType<typeof withUpkeep>>()(
  "t3/kin/files/KinFiles",
) {}

export const make = Effect.fn("KinFiles.make")(function* (roots: FilesRoots) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Effect.serviceOption(KinAttachmentStore);
  const lock = yield* Semaphore.make(1);
  return withUpkeep(build(roots, sql, store, lock));
});

/** The service, and the Docs mirror it gives every doc write on this host. */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const files = yield* make({ stateDir: config.stateDir, attachmentsDir: config.attachmentsDir });
    return Context.make(KinFiles, files).pipe(Context.add(KinDocMirror, files.mirror));
  }),
);
