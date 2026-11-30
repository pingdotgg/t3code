import * as Layer from "effect/Layer";

import * as HandoffBot from "./HandoffBot.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

/** For toolkit tests that never move a thread: the services its tools declare. */
export const layerUnused = Layer.mergeAll(
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
  Layer.mock(HandoffBot.HandoffBot)({}),
);
