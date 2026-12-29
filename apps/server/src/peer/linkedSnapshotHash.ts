// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash the already encoded SSE data synchronously at either end of a link.
import * as NodeCrypto from "node:crypto";

/** Equal event sequences alone do not guarantee equal history windows or wire opt-ins. */
export const linkedSnapshotHash = (json: string) => NodeCrypto.hash("sha256", json, "hex");
