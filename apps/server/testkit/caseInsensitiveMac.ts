// oxlint-disable effecttsgo/node-builtin-import -- a skip condition is read before any service exists
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";

/** A Mac that opens a temp folder in any letter case. A case-sensitive disk does not. */
export const caseInsensitiveMac =
  HostProcess.Platform.defaultValue() === "darwin" &&
  NodeFS.existsSync(NodeOS.tmpdir().toUpperCase());
