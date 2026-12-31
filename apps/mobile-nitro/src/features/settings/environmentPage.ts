import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { createContext, use } from "react";
import type { ViewRef } from "nitro-ui-renderer";

import type { useConnectionDiagnosis, useEnvironmentAccess } from "./environmentActions.ts";
import type { useEnvironmentUpdate } from "./useEnvironmentUpdate.ts";

interface EnvironmentPage {
  readonly presentation: EnvironmentPresentation;
  readonly access: ReturnType<typeof useEnvironmentAccess>;
  readonly state: ReturnType<typeof useConnectionDiagnosis>["state"];
  readonly diagnosis: ReturnType<typeof useConnectionDiagnosis>["diagnosis"];
  readonly update: ReturnType<typeof useEnvironmentUpdate>;
  readonly routeIds: ReadonlyArray<string>;
  /** What the icon picker is placed in. */
  readonly pageRef: { readonly current: ViewRef | null };
}

/**
 * What the page's blocks draw. They read it here instead of taking props, so the list keeps the same
 * nodes for as long as the page is open and only the block that changed draws again.
 */
export const EnvironmentPageContext = createContext<EnvironmentPage | null>(null);

export function useEnvironmentPage(): EnvironmentPage {
  const page = use(EnvironmentPageContext);
  if (page === null) throw new Error("An environment block was drawn outside its page.");
  return page;
}
