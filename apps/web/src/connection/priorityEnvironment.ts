import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import type { AppRouter } from "../router";

let activeRouter: AppRouter | null = null;

export function setWebPriorityRouter(router: AppRouter): void {
  activeRouter = router;
}

function readInitialWebPriorityEnvironment(): string | null {
  const params = (activeRouter?.matchRoutes(activeRouter.state.location).at(-1)?.params ??
    {}) as Readonly<Record<string, unknown>>;
  const draftId = typeof params.draftId === "string" ? (params.draftId as DraftId) : null;
  const routeId =
    params.environmentId ??
    params.viaEnvironmentId ??
    (draftId && useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId);
  return typeof routeId === "string" && routeId.length > 0 ? routeId : null;
}

export const layerInitialWebPriorityEnvironment = Layer.succeed(
  EnvironmentRegistry.InitialPriorityEnvironment,
  Effect.sync(readInitialWebPriorityEnvironment),
);
