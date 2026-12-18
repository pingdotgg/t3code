import * as Context from "../../Context.ts"
import type * as Command from "../Command.ts"

/** @internal */
export const nameOf = (definition: Command.Definition.Any): string =>
  Context.isKey(definition)
    ? definition.key
    : (definition as Command.Factory<any, any, any>).name

/** @internal */
export const groupKeyOf = (
  definition: Command.Definition.Any,
  group: unknown
): string | undefined => group === undefined ? undefined : definition["~group"](group)?.key
