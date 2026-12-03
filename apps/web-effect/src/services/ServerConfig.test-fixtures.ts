import type { ServerConfig as ServerConfigValue } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ServerConfig } from "./ServerConfig.ts";

/** Tests: emits `initial` (when given) and stays open, like a live subscription. */
export const makeMemory = (initial?: ServerConfigValue) =>
  Layer.succeed(ServerConfig, {
    config:
      initial === undefined ? Stream.never : Stream.concat(Stream.succeed(initial), Stream.never),
  });

export const layerMemory = makeMemory();
