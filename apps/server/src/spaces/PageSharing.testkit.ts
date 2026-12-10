import * as Layer from "effect/Layer";

import * as FormLinkService from "./FormLinkService.ts";
import * as PageShareService from "./PageShareService.ts";

/** Stands in for the public sharing services where a test mounts the server layer but never shares. */
export const layer = Layer.mergeAll(
  Layer.mock(PageShareService.SpacePageShareService)({}),
  Layer.mock(FormLinkService.SpaceFormLinkService)({}),
);
