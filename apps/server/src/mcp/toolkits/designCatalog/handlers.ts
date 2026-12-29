import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Operations from "../../../designCatalog/DesignCatalogOperations.ts";
import { DesignCatalogService } from "../../../designCatalog/DesignCatalogService.ts";
import { DesignCatalogError } from "../../../designCatalog/DesignCatalogTypes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesignCatalogToolkit } from "./tools.ts";

// A first call waits for the download it starts (20 s) and then reads guides.
const READ_TIMEOUT = Duration.seconds(60);
const REFRESH_TIMEOUT = Duration.seconds(45);

/** Design catalog tools are served only while Labs has them on, and only when the service is built in. */
const withService = <A, E, R>(
  run: Effect.Effect<A, E, R | DesignCatalogService>,
): Effect.Effect<
  A,
  E | DesignCatalogError,
  Exclude<R, DesignCatalogService> | McpInvocationContext.McpInvocationContext
> =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.designCatalog !== true) {
      return yield* new DesignCatalogError({
        reason: "off",
        message:
          "The design pattern catalog is off. The user turns it on in Settings, Labs, Design pattern catalog.",
      });
    }
    const service = yield* Effect.serviceOption(DesignCatalogService);
    if (service._tag === "None") {
      return yield* new DesignCatalogError({
        reason: "unavailable",
        message: "The design pattern catalog is not available in this server build.",
      });
    }
    return yield* run.pipe(Effect.provideService(DesignCatalogService, service.value));
  }) as Effect.Effect<
    A,
    E | DesignCatalogError,
    Exclude<R, DesignCatalogService> | McpInvocationContext.McpInvocationContext
  >;

export const layer = McpToolAccess.toLayer(DesignCatalogToolkit, {
  designcatalog_find_patterns: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) => withService(Operations.findPatterns(input))),
    READ_TIMEOUT,
  ),
  designcatalog_search_interactions: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) => withService(Operations.searchInteractions(input))),
    READ_TIMEOUT,
  ),
  designcatalog_get_guide: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) => withService(Operations.getGuide(input))),
    READ_TIMEOUT,
  ),
  designcatalog_get_media: McpToolAccess.audited(
    McpToolAccess.readsAsCaller(({ code }) => withService(Operations.getMedia(code))),
    READ_TIMEOUT,
  ),
  designcatalog_list_apps: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) => withService(Operations.listApps(input))),
    READ_TIMEOUT,
  ),
  designcatalog_list_tags: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) => withService(Operations.listTagsOrCategories(input))),
    READ_TIMEOUT,
  ),
  designcatalog_refresh_catalog: McpToolAccess.audited(
    McpToolAccess.readsAsCaller(({ statusOnly }) =>
      withService(Operations.refreshCatalog(statusOnly)),
    ),
    REFRESH_TIMEOUT,
  ),
});
