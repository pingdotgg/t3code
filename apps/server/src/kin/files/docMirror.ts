import type { KinOrgId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Told by Docs when a doc's version or home commits, so its file in Files follows. The write
 * itself never waits on the disk: the server's Files layer mirrors after the commit, in the
 * background, and the sweep catches anything a failed mirror left behind. A no-op wherever
 * Files isn't running (tests, the `kin` CLI).
 */
export class KinDocMirror extends Context.Reference<{
  readonly written: (orgId: KinOrgId, recordId: string) => Effect.Effect<void>;
}>("t3/kin/files/KinDocMirror", { defaultValue: () => ({ written: () => Effect.void }) }) {}
