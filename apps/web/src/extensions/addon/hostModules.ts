/**
 * The modules this web app shares with a runtime add-on: exactly the web half of
 * `ADDON_HOST_MODULES`, each the app's own instance. The add-on build rewrites the add-on's imports
 * of these specifiers into reads of this map (docs/internals/19_runtime-addon.md).
 */
import { ADDON_HOST_MODULES_KEY } from "@t3tools/contracts/addon";
import * as ExtensionApi from "@t3tools/extension-api";
import * as ExtensionApiWeb from "@t3tools/extension-api/web";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";

import * as HostUi from "../hostUi";

export const WEB_HOST_MODULES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["@t3tools/extension-api", ExtensionApi],
  ["@t3tools/extension-api/web", ExtensionApiWeb],
  ["@t3tools/extension-host/web-ui", HostUi],
  ["react", React],
  ["react/jsx-runtime", JsxRuntime],
  ["effect/Clock", Clock],
  ["effect/Context", Context],
  ["effect/Duration", Duration],
  ["effect/Effect", Effect],
  ["effect/Fiber", Fiber],
  ["effect/Layer", Layer],
  ["effect/Option", Option],
  ["effect/PubSub", PubSub],
  ["effect/Ref", Ref],
  ["effect/Schema", Schema],
  ["effect/Semaphore", Semaphore],
  ["effect/Stream", Stream],
  ["effect/rpc/Rpc", Rpc],
  ["effect/rpc/RpcGroup", RpcGroup],
]);

/** Publishes the host modules where add-on code reads them. Idempotent. */
export function publishWebHostModules(): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for(ADDON_HOST_MODULES_KEY)] = WEB_HOST_MODULES;
}
