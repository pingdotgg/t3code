// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 digest of a serialized snapshot.
import * as NodeCrypto from "node:crypto";

/** Equal event sequences alone do not guarantee equal history windows or wire opt-ins. */
export const linkedSnapshotHash = (json: string) => NodeCrypto.hash("sha256", json, "hex");
