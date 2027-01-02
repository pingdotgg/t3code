import * as Schema from "effect/Schema";
import * as UiAtom from "effect/ui/UiAtom";

import { storedAtom } from "../../lib/storage.ts";

/** apps/web's key and JSON boolean: Wrapped was opened on this browser, so its dot is gone. */
export const StoredWrappedOpened = UiAtom.share(
  storedAtom("t3code:wrapped-2026-opened", Schema.Boolean, () => false),
  { name: "StoredWrappedOpened", schema: Schema.Boolean },
);
