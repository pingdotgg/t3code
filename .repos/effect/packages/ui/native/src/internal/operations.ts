import type * as Context from "effect/Context"
import type * as Native from "../Native.ts"

type Operations = Context.Service.Shape<typeof Native.Host>

export const operations = (
  base: Pick<Operations, "command" | "accessibilityEvent" | "measure">
): Operations => ({
  ...base,
  focus: (n) => base.command(n, "focus"),
  blur: (n) => base.command(n, "blur"),
  scrollTo: (n, x, y, animated = true) => base.command(n, "scrollTo", [x, y, animated]),
  scrollToEnd: (n, animated = true) => base.command(n, "scrollToEnd", [animated])
})
