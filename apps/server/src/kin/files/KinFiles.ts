import type { KinOrgId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import { build, diskSettled, type FilesRoots } from "./core.ts";
import { KinDocMirror } from "./docMirror.ts";
import { filesSwitch } from "./switch.ts";
import { withUpkeep } from "./upkeep.ts";

export { ASK_OWNER, diskMessage, OUTSIDE_FILES, OWNERS_ALWAYS } from "./core.ts";
export type { FilesActor } from "./visibility.ts";

/**
 * Lists, opens and changes the company's files, deciding every item from stored rows. `on` is
 * the host's switch: off, nothing reaches the rest.
 */
export class KinFiles extends Context.Service<
  KinFiles,
  ReturnType<typeof withUpkeep> & { readonly on: boolean }
>()("t3/kin/files/KinFiles") {}

export const make = Effect.fn("KinFiles.make")(function* (roots: FilesRoots, on = true) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Effect.serviceOption(KinAttachmentStore);
  const lock = yield* Semaphore.make(1);
  return { ...withUpkeep(build(roots, sql, store, lock)), on };
});

/** The service, and the Docs mirror it gives every doc write on this host. */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const on = yield* filesSwitch;
    const files = yield* make(
      { stateDir: config.stateDir, attachmentsDir: config.attachmentsDir },
      on,
    );
    // Dark: Docs keeps its own no-op mirror, and nothing here ever runs.
    if (!on) return Context.make(KinFiles, files);
    const sql = yield* SqlClient.SqlClient;
    // Stopped steps still finish on disk: wait for them before the folders can go.
    yield* Effect.addFinalizer(() => diskSettled);
    const scope = yield* Effect.scope;
    // After the doc's write commits, in the background but inside this layer's life.
    const mirror = {
      written: Effect.fn("KinDocMirror.written")((orgId: KinOrgId, recordId: string) =>
        sql.afterCommit(
          files.syncDoc(orgId, recordId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Kin couldn't mirror a doc into Files.", cause),
            ),
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
        ),
      ),
    };
    return Context.make(KinFiles, files).pipe(Context.add(KinDocMirror, mirror));
  }),
);
