import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ProjectFavicons } from "./ProjectFavicons.ts";

/** Play tests have no server: every project shows its monogram. */
export const layerMemory = Layer.succeed(ProjectFavicons, { stream: () => Stream.empty });
