import type { RegisterServerExtension } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";

/** No extension: nothing to register. */
export const registerServerExtension: RegisterServerExtension = () => Effect.void;
