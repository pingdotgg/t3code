import type {
  LanGroupClientCommandInput,
  LanGroupCommandResult,
  LanGroupCreateInput,
  LanGroupEmptyResult,
  LanGroupError,
  LanGroupJoinInput,
  LanGroupListResult,
  LanGroupRef,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

/**
 * What this machine's own clients call over RPC (`lanGroup.*` in ws.ts), for hosted and joined
 * groups alike. Implemented by the host line (`../host/`).
 */
export class LanGroupClient extends Context.Service<
  LanGroupClient,
  {
    readonly list: () => Stream.Stream<LanGroupListResult, LanGroupError>;
    readonly create: (input: LanGroupCreateInput) => Effect.Effect<LanGroupRef, LanGroupError>;
    readonly join: (input: LanGroupJoinInput) => Effect.Effect<LanGroupRef, LanGroupError>;
    readonly leave: (input: LanGroupRef) => Effect.Effect<LanGroupEmptyResult, LanGroupError>;
    /** A snapshot first, then events; `connection` items when the link to the host changes. */
    readonly subscribe: (input: LanGroupRef) => Stream.Stream<LanGroupStreamItem, LanGroupError>;
    readonly command: (
      input: LanGroupClientCommandInput,
    ) => Effect.Effect<LanGroupCommandResult, LanGroupError>;
  }
>()("t3/lanGroup/ports/LanGroupClient") {}
